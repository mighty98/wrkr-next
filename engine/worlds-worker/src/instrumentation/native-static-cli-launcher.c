/* Trusted launch boundary for a static, stdio-only Linux/aarch64 CLI.
 * This preserves executable bytes; it does not establish data/control-flow
 * integrity, request causality, or complete source coverage. */
#define _GNU_SOURCE
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/memfd.h>
#include <linux/seccomp.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/personality.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <unistd.h>

#if !defined(__aarch64__)
#error This launch policy is qualified only for Linux aarch64.
#endif
#define EXEC_FD 64
#define MAX_EXECUTABLE_BYTES (128ULL*1024*1024)
#define DENY (SECCOMP_RET_ERRNO | EPERM)
#define STMT(c,k) ((struct sock_filter) BPF_STMT(c,k))
#define JUMP(c,k,t,f) ((struct sock_filter) BPF_JUMP(c,k,t,f))
extern long native_exec(int,const char *,char **,char **,int);
extern char native_exec_return[];
__asm__(".text\n.global native_exec\nnative_exec:\nmov x8, #281\nsvc #0\n.global native_exec_return\nnative_exec_return:\nret\n");
static void fail(const char *s) { perror(s); exit(125); }
static void require(int ok,const char *s) { if(!ok) { errno=EINVAL; fail(s); } }
static void exact(int fd,void *p,size_t n,off_t o) { require(pread(fd,p,n,o)==(ssize_t)n,"ELF read"); }
static void validate_elf(int fd) {
  Elf64_Ehdr h; struct stat st; exact(fd,&h,sizeof h,0); if(fstat(fd,&st))fail("fstat");
  require(S_ISREG(st.st_mode)&&st.st_size>0,"regular executable");
  require(!memcmp(h.e_ident,ELFMAG,SELFMAG)&&h.e_ident[EI_CLASS]==ELFCLASS64&&h.e_ident[EI_DATA]==ELFDATA2LSB&&h.e_type==ET_EXEC&&h.e_machine==EM_AARCH64&&h.e_phentsize==sizeof(Elf64_Phdr)&&h.e_phnum>0&&h.e_phnum<1024,"static aarch64 ELF");
  require(h.e_phoff<=(uint64_t)st.st_size&&(uint64_t)h.e_phnum*sizeof(Elf64_Phdr)<=(uint64_t)st.st_size-h.e_phoff,"program headers");
  Elf64_Phdr *ps=calloc(h.e_phnum,sizeof *ps); if(!ps)fail("calloc"); exact(fd,ps,h.e_phnum*sizeof *ps,h.e_phoff);
  uint64_t page=(uint64_t)sysconf(_SC_PAGESIZE); int entry=0;
  require(page>0&&!(page&(page-1)),"kernel page size");
  for(int i=0;i<h.e_phnum;i++) {
    Elf64_Phdr p=ps[i]; require(p.p_type!=PT_INTERP&&p.p_type!=PT_DYNAMIC,"dynamic ELF unsupported");
    if(p.p_type==PT_GNU_STACK)require(!(p.p_flags&PF_X),"executable stack unsupported");
    if(p.p_type!=PT_LOAD)continue;
    require(p.p_filesz<=p.p_memsz&&p.p_offset<=(uint64_t)st.st_size&&p.p_filesz<=(uint64_t)st.st_size-p.p_offset&&p.p_memsz<=UINT64_MAX-page&&p.p_vaddr<=UINT64_MAX-p.p_memsz-page,"ELF segment bounds");
    require((p.p_flags&(PF_W|PF_X))!=(PF_W|PF_X),"writable executable segment");
    if(p.p_flags&PF_X)require((uintptr_t)native_exec_return<(p.p_vaddr&~(page-1))||(uintptr_t)native_exec_return-4>=((p.p_vaddr+p.p_memsz+page-1)&~(page-1)),"target overlaps trusted syscall instruction");
    if((p.p_flags&PF_X)&&h.e_entry>=p.p_vaddr&&h.e_entry-p.p_vaddr<p.p_filesz)entry=1;
    uint64_t low=p.p_vaddr&~(page-1),high=(p.p_vaddr+p.p_memsz+page-1)&~(page-1);
    for(int j=0;j<i;j++)if(ps[j].p_type==PT_LOAD) {
      uint64_t jl=ps[j].p_vaddr&~(page-1),jh=(ps[j].p_vaddr+ps[j].p_memsz+page-1)&~(page-1);
      require(high<=jl||jh<=low,"overlapping ELF load pages");
    }
  }
  require(entry,"executable entry"); free(ps);
}
static struct sock_filter filters[256]; static unsigned nf;
static void emit(struct sock_filter f){require(nf<256,"filter size");filters[nf++]=f;}
static void allow(int nr){emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,nr,0,1));emit(STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW));}
static void restricted(int nr,unsigned arg,uint32_t value) {
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,nr,0,7));
  emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args)+arg*8+4));
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,0,1,0));emit(STMT(BPF_RET|BPF_K,DENY));
  emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args)+arg*8));
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,value,0,1));emit(STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW));emit(STMT(BPF_RET|BPF_K,DENY));
}
static void install(void) {
  emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,arch)));
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,AUDIT_ARCH_AARCH64,1,0));emit(STMT(BPF_RET|BPF_K,SECCOMP_RET_KILL_PROCESS));
  emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,nr)));
  /* The closed descriptor alone is insufficient: an absolute path ignores it.
   * Permit exec only at this trusted launcher's instruction, absent from every
   * target executable page and impossible to map executable after exec. */
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,SYS_execveat,0,13));
  unsigned offsets[]={offsetof(struct seccomp_data,args),offsetof(struct seccomp_data,args)+4*8,offsetof(struct seccomp_data,instruction_pointer),offsetof(struct seccomp_data,instruction_pointer)+4};
  uint32_t values[]={EXEC_FD,AT_EMPTY_PATH,(uint32_t)(uintptr_t)native_exec_return,(uint32_t)((uintptr_t)native_exec_return>>32)};
  for(unsigned i=0;i<4;i++){emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsets[i]));emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,values[i],1,0));emit(STMT(BPF_RET|BPF_K,DENY));}
  emit(STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW));
  restricted(SYS_clone,0,CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_SYSVSEM|CLONE_THREAD);
  /* Go checks inherited stdio flags. These queries cannot duplicate a handle. */
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,SYS_fcntl,0,5));
  emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args)+8));
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,F_GETFD,2,0));
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,F_GETFL,1,0));
  emit(STMT(BPF_RET|BPF_K,DENY));emit(STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW));
  /* Go reserves then replaces anonymous pages. Replacement is non-executable;
   * no allowed syscall can restore executable permissions to those pages. */
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,SYS_mmap,0,7));
  emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args)+2*8));
  emit(JUMP(BPF_JMP|BPF_JSET|BPF_K,PROT_EXEC,4,0));
  emit(STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args)+3*8));
  emit(JUMP(BPF_JMP|BPF_JSET|BPF_K,MAP_ANONYMOUS,0,2));
  emit(STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW));
  emit(STMT(BPF_RET|BPF_K,DENY));emit(STMT(BPF_RET|BPF_K,DENY));
  int plain[]={SYS_read,SYS_write,SYS_readv,SYS_writev,SYS_close,SYS_fstat,SYS_lseek,
    SYS_brk,SYS_munmap,SYS_madvise,SYS_futex,SYS_sched_yield,SYS_sched_getaffinity,
    SYS_rt_sigaction,SYS_rt_sigprocmask,SYS_rt_sigreturn,SYS_sigaltstack,
    SYS_getpid,SYS_gettid,SYS_getuid,SYS_geteuid,SYS_getgid,SYS_getegid,
    SYS_clock_gettime,SYS_clock_getres,SYS_nanosleep,SYS_clock_nanosleep,
    SYS_getrandom,SYS_uname,SYS_getrusage,SYS_exit,SYS_exit_group,
    SYS_set_tid_address,SYS_set_robust_list,SYS_epoll_create1,SYS_epoll_ctl,
    SYS_epoll_pwait,SYS_eventfd2};
  for(unsigned i=0;i<sizeof plain/sizeof *plain;i++)allow(plain[i]);
  restricted(SYS_tgkill,0,getpid());
  /* clone3 has an indirect flags structure; force the reviewed clone ABI. */
#ifdef SYS_clone3
  emit(JUMP(BPF_JMP|BPF_JEQ|BPF_K,SYS_clone3,0,1));emit(STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|ENOSYS));
#endif
  emit(STMT(BPF_RET|BPF_K,DENY));
  struct sock_fprog prog={.len=nf,.filter=filters};
  if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)||syscall(SYS_seccomp,SECCOMP_SET_MODE_FILTER,0,&prog))fail("seccomp");
}
int main(int argc,char **argv) {
  require(argc>=2,"usage: launcher /static/target [arguments]");
  require(getpid()!=1,"launcher requires a separate namespace init for SIGSTOP rendezvous");
  if(personality(0)<0)fail("clear inherited executable-read personality");
  for(int i=0;i<3;i++){struct stat s;if(fstat(i,&s))fail("stdio");require(S_ISFIFO(s.st_mode)||(S_ISCHR(s.st_mode)&&major(s.st_rdev)==1&&minor(s.st_rdev)==3),"stdio must be pipe or null");}
  int in=open(argv[1],O_RDONLY|O_CLOEXEC|O_NOFOLLOW);if(in<0)fail("open executable");
  struct stat input;if(fstat(in,&input))fail("input stat");
  require(S_ISREG(input.st_mode)&&input.st_size>0&&(uint64_t)input.st_size<=MAX_EXECUTABLE_BYTES,"executable size bound");
  int fd=syscall(SYS_memfd_create,"worlds-static-cli",MFD_CLOEXEC|MFD_ALLOW_SEALING);if(fd<0)fail("memfd");
  char buf[65536];ssize_t n;uint64_t copied=0;while((n=read(in,buf,sizeof buf))>0){copied+=n;require(copied<=MAX_EXECUTABLE_BYTES,"executable copy bound");ssize_t p=0;while(p<n){ssize_t w=write(fd,buf+p,n-p);if(w<=0)fail("copy executable");p+=w;}}if(n<0)fail("read executable");close(in);
  require(copied==(uint64_t)input.st_size,"executable size changed while copying");
  validate_elf(fd);if(fchmod(fd,0500)||fcntl(fd,F_ADD_SEALS,F_SEAL_WRITE|F_SEAL_GROW|F_SEAL_SHRINK|F_SEAL_SEAL))fail("seal executable");
  if(dup3(fd,EXEC_FD,O_CLOEXEC)<0)fail("exec descriptor");
  if(fd!=EXEC_FD)close(fd);
  if(syscall(SYS_close_range,3,EXEC_FD-1,0)||syscall(SYS_close_range,EXEC_FD+1,UINT_MAX,0))fail("close descriptors");
  struct rlimit limit={EXEC_FD,EXEC_FD};if(setrlimit(RLIMIT_NOFILE,&limit))fail("descriptor limit");
  struct stat st;if(fstat(EXEC_FD,&st))fail("sealed stat");
  dprintf(2,"WORLDS_NATIVE_READY pid=%ld fd=%d dev=%llu ino=%llu bytes=%lld seals=%d execPc=%llu policy=static-stdio-aarch64-v1\n",(long)getpid(),EXEC_FD,(unsigned long long)st.st_dev,(unsigned long long)st.st_ino,(long long)st.st_size,fcntl(EXEC_FD,F_GET_SEALS),(unsigned long long)(uintptr_t)native_exec_return);
  if(raise(SIGSTOP))fail("rendezvous");
  install();char *env[]={"LANG=C","GODEBUG=",NULL};
  native_exec(EXEC_FD,"",argv+1,env,AT_EMPTY_PATH);
  static const char error[]="WORLDS_NATIVE_EXEC_FAILED\n";write(2,error,sizeof error-1);_exit(125);
}
