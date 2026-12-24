// Operator-owned Linux observer. No target memory/log is an event source.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

type probeFunction struct {
	Symbol     string `json:"symbol"`
	FileOffset string `json:"fileOffset"`
}
type observerInput struct {
	InitPID              int             `json:"initPid,omitempty"`
	MaxThreads           int             `json:"maxThreads"`
	MaxFunctions         int             `json:"maxFunctions"`
	ExecPC               string          `json:"execPc"`
	PID                  int             `json:"pid"`
	SessionID            string          `json:"sessionId"`
	ExecutableDigest     string          `json:"executableDigest"`
	Functions            []probeFunction `json:"functions"`
	WallMs               int             `json:"wallMs"`
	ObserverSourceDigest string          `json:"observerSourceDigest"`
}
type perfAttr struct {
	Type, Size                                          uint32
	Config, SamplePeriod, SampleType, ReadFormat, Flags uint64
	WakeupEvents, BPType                                uint32
	Config1, Config2, BranchSampleType, SampleRegsUser  uint64
	SampleStackUser                                     uint32
	ClockID                                             int32
	SampleRegsIntr                                      uint64
	AuxWatermark                                        uint32
	SampleMaxStack, Reserved2                           uint16
	AuxSampleSize, Reserved3                            uint32
	SigData                                             uint64
}
type threadIdentity struct {
	TID            int    `json:"tid"`
	StartTimeTicks string `json:"startTimeTicks"`
	TerminalStatus uint32 `json:"terminalStatus"`
	ExitObserved   bool   `json:"exitObserved"`
}
type counter struct {
	TID           int    `json:"tid"`
	Symbol        string `json:"symbol"`
	FileOffset    string `json:"fileOffset"`
	Count         uint64 `json:"count"`
	TimeEnabledNs uint64 `json:"timeEnabledNs"`
	TimeRunningNs uint64 `json:"timeRunningNs"`
}

func digest(b []byte) string { h := sha256.Sum256(b); return "sha256:" + hex.EncodeToString(h[:]) }
func ioctl(fd int, request uintptr) error {
	_, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), request, 0)
	if e != 0 {
		return e
	}
	return nil
}
func processState(pid int) (string, string, error) {
	b, e := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if e != nil {
		return "", "", e
	}
	at := strings.LastIndex(string(b), ") ")
	if at < 0 {
		return "", "", fmt.Errorf("invalid process identity")
	}
	parts := strings.Fields(string(b)[at+2:])
	if len(parts) < 20 {
		return "", "", fmt.Errorf("invalid process identity")
	}
	return parts[0], parts[19], nil
}
func execIntegrityGate(pid int, pcText string, identity *syscall.Stat_t, wallMs int) (string, error) {
	pc, e := strconv.ParseUint(strings.TrimPrefix(pcText, "0x"), 16, 64)
	if e != nil || pc < 4 {
		return "", fmt.Errorf("trusted exec PC required")
	}
	// ptrace ownership belongs to an OS thread, not a Go goroutine.

	_, _, errno := syscall.Syscall6(syscall.SYS_PTRACE, 0x4206, uintptr(pid), 0, 0x10|0x8|0x2|0x4|0x100000, 0, 0)
	if errno != 0 {
		return "", fmt.Errorf("exec integrity seize failed: %v", errno)
	}
	attached := true
	defer func() {
		if attached {
			syscall.Kill(pid, syscall.SIGKILL)
			syscall.Syscall6(syscall.SYS_PTRACE, 7, uintptr(pid), 0, uintptr(syscall.SIGKILL), 0, 0)
		}
	}()
	if e = syscall.Kill(pid, syscall.SIGCONT); e != nil {
		return "", e
	}
	deadline := time.Now().Add(time.Duration(wallMs) * time.Millisecond)
	for {
		var status syscall.WaitStatus
		n, e := syscall.Wait4(pid, &status, syscall.WNOHANG|0x40000000, nil)
		if e == syscall.EINTR {
			continue
		}
		if e != nil {
			return "", fmt.Errorf("exec-stop wait failed: %v", e)
		}
		if n == 0 {
			if time.Now().After(deadline) {
				return "", fmt.Errorf("exec-stop deadline exceeded")
			}
			time.Sleep(time.Millisecond)
			continue
		}
		if !status.Stopped() {
			return "", fmt.Errorf("target exited before integrity gate")
		}
		if uint32(status)>>16 == 4 {
			break
		}
		if event := uint32(status) >> 16; event != 0 && event != 128 {
			return "", fmt.Errorf("unexpected pre-exec process event")
		}
		sig := status.StopSignal()
		if sig != syscall.SIGSTOP && sig != syscall.SIGCONT && sig != syscall.SIGTRAP {
			return "", fmt.Errorf("unexpected pre-exec stop: %v", sig)
		}
		if e = syscall.PtraceCont(pid, 0); e != nil {
			return "", e
		}
	}
	exe, e := os.Stat(fmt.Sprintf("/proc/%d/exe", pid))
	if e != nil {
		return "", e
	}
	st, ok := exe.Sys().(*syscall.Stat_t)
	if !ok || st.Dev != identity.Dev || st.Ino != identity.Ino {
		return "", fmt.Errorf("exec inode differs from sealed image")
	}
	maps, e := os.ReadFile(fmt.Sprintf("/proc/%d/maps", pid))
	if e != nil || len(maps) > 1024*1024 {
		return "", fmt.Errorf("exec maps unavailable")
	}
	imageRX := 0
	for _, line := range strings.Split(strings.TrimSpace(string(maps)), "\n") {
		f := strings.Fields(line)
		if len(f) < 5 {
			return "", fmt.Errorf("invalid exec mapping")
		}
		r := strings.Split(f[0], "-")
		if len(r) != 2 {
			return "", fmt.Errorf("invalid exec range")
		}
		lo, e1 := strconv.ParseUint(r[0], 16, 64)
		hi, e2 := strconv.ParseUint(r[1], 16, 64)
		if e1 != nil || e2 != nil || hi <= lo {
			return "", fmt.Errorf("invalid exec range")
		}
		if !strings.Contains(f[1], "x") {
			continue
		}
		if strings.Contains(f[1], "w") || (pc >= lo && pc < hi) || (pc-4 >= lo && pc-4 < hi) {
			return "", fmt.Errorf("mutable or trusted-PC alias executable mapping")
		}
		ino, e := strconv.ParseUint(f[4], 10, 64)
		if e != nil {
			return "", e
		}
		devParts := strings.Split(f[3], ":")
		if len(devParts) != 2 {
			return "", fmt.Errorf("invalid mapping device")
		}
		major, e1 := strconv.ParseUint(devParts[0], 16, 64)
		minor, e2 := strconv.ParseUint(devParts[1], 16, 64)
		devMajor := (identity.Dev>>8)&0xfff | (identity.Dev>>32)&0xfffff000
		devMinor := identity.Dev&0xff | (identity.Dev>>12)&0xffffff00
		if e1 != nil || e2 != nil {
			return "", fmt.Errorf("invalid mapping device")
		}
		if ino == identity.Ino && major == devMajor && minor == devMinor {
			imageRX++
		} else if !(len(f) == 6 && f[5] == "[vdso]") {
			return "", fmt.Errorf("unadmitted executable mapping")
		}
	}
	if imageRX == 0 {
		return "", fmt.Errorf("sealed executable mapping absent")
	}
	mapsDigest := digest(maps)
	attached = false
	return mapsDigest, nil
}
func boundedRead(path string, maximum int64) ([]byte, error) {
	if path == "-" {
		b, e := io.ReadAll(io.LimitReader(os.Stdin, maximum+1))
		if e != nil || int64(len(b)) > maximum {
			return nil, fmt.Errorf("bounded stdin exceeded")
		}
		return b, nil
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, e
	}
	defer f.Close()
	b, e := io.ReadAll(io.LimitReader(f, maximum+1))
	if e != nil || int64(len(b)) > maximum {
		return nil, fmt.Errorf("bounded input exceeded")
	}
	return b, nil
}
func strictJSON(raw []byte, value any) error {
	scan := json.NewDecoder(bytes.NewReader(raw))
	depth := 0
	var walk func() error
	walk = func() error {
		depth++
		defer func() { depth-- }()
		if depth > 32 {
			return fmt.Errorf("JSON nesting exceeded")
		}
		token, e := scan.Token()
		if e != nil {
			return e
		}
		d, ok := token.(json.Delim)
		if !ok {
			return nil
		}
		switch d {
		case '{':
			seen := map[string]bool{}
			for scan.More() {
				k, e := scan.Token()
				if e != nil {
					return e
				}
				key, ok := k.(string)
				if !ok || seen[key] {
					return fmt.Errorf("duplicate JSON key")
				}
				seen[key] = true
				if e = walk(); e != nil {
					return e
				}
			}
		case '[':
			for scan.More() {
				if e = walk(); e != nil {
					return e
				}
			}
		default:
			return fmt.Errorf("invalid JSON structure")
		}
		_, e = scan.Token()
		return e
	}
	if e := walk(); e != nil {
		return e
	}
	if _, e := scan.Token(); e != io.EOF {
		return fmt.Errorf("trailing JSON value")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	return decoder.Decode(value)
}
func run() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if len(os.Args) != 2 {
		return fmt.Errorf("exact observer manifest required")
	}
	raw, e := boundedRead(os.Args[1], 65536)
	if e != nil || len(raw) > 65536 {
		return fmt.Errorf("observer manifest unavailable")
	}
	var input observerInput
	if strictJSON(raw, &input) != nil || (input.PID < 1 && input.InitPID < 1) || (input.PID > 0 && input.InitPID > 0) || len(input.SessionID) < 16 || len(input.SessionID) > 128 || len(input.Functions) == 0 || len(input.Functions) > input.MaxFunctions || input.MaxFunctions < 1 || input.MaxFunctions > 64 || input.MaxThreads < 1 || input.MaxThreads > 64 || input.WallMs < 1 || input.WallMs > 60000 {
		return fmt.Errorf("invalid bounded observer request")
	}
	initStart := ""
	if input.InitPID > 0 {
		_, initial, e := processState(input.InitPID)
		if e != nil {
			return fmt.Errorf("owned container init identity unavailable")
		}
		children, e := boundedRead(fmt.Sprintf("/proc/%d/task/%d/children", input.InitPID, input.InitPID), 4096)
		if e != nil {
			return e
		}
		fields := strings.Fields(string(children))
		if len(fields) != 1 {
			return fmt.Errorf("owned init must have exactly one launcher child")
		}
		child, e := strconv.Atoi(fields[0])
		if e != nil || child < 1 {
			return fmt.Errorf("invalid launcher child")
		}
		_, again, e := processState(input.InitPID)
		if e != nil || initial != again {
			return fmt.Errorf("init identity changed")
		}
		input.PID = child
		initStart = initial
	}
	state, start, e := processState(input.PID)
	if e != nil || state != "T" {
		return fmt.Errorf("owned launcher is not stopped before initial exec")
	}
	pidfd, _, errno := syscall.Syscall(434, uintptr(input.PID), 0, 0)
	if errno != 0 {
		return fmt.Errorf("pidfd unavailable: %v", errno)
	}
	defer syscall.Close(int(pidfd))
	target := fmt.Sprintf("/proc/%d/fd/64", input.PID)
	file, e := os.Open(target)
	if e != nil {
		return fmt.Errorf("sealed executable descriptor unavailable")
	}
	defer file.Close()
	stat, e := file.Stat()
	if e != nil || stat.Size() < 1 || stat.Size() > 128*1024*1024 {
		return fmt.Errorf("invalid executable size")
	}
	data, e := io.ReadAll(io.LimitReader(file, 128*1024*1024+1))
	if e != nil || digest(data) != input.ExecutableDigest {
		return fmt.Errorf("sealed executable bytes differ")
	}
	identity, ok := stat.Sys().(*syscall.Stat_t)
	if !ok {
		return fmt.Errorf("kernel inode identity unavailable")
	}
	seals, _, errno := syscall.Syscall(syscall.SYS_FCNTL, file.Fd(), 1034, 0)
	if errno != 0 || seals&15 != 15 {
		return fmt.Errorf("immutable executable seals absent")
	}
	pmuBytes, e := os.ReadFile("/sys/bus/event_source/devices/uprobe/type")
	if e != nil {
		return fmt.Errorf("kernel uprobe PMU unavailable")
	}
	pmu, e := strconv.ParseUint(strings.TrimSpace(string(pmuBytes)), 10, 32)
	if e != nil {
		return fmt.Errorf("kernel uprobe PMU invalid")
	}
	threadIDs := []int{}
	threadRecords := map[int]*threadIdentity{}
	fds := []int{}
	defer func() {
		for _, fd := range fds {
			ioctl(fd, 0x2401)
			syscall.Close(fd)
		}
	}()
	path := append([]byte(fmt.Sprintf("/proc/self/fd/%d", file.Fd())), 0)
	attachThread := func(tid int) error {
		state, start, e := processState(tid)
		if e != nil || (state != "T" && state != "t") {
			return fmt.Errorf("thread not stopped before counter admission")
		}
		status, e := boundedRead(fmt.Sprintf("/proc/%d/status", tid), 65536)
		if e != nil {
			return e
		}
		tgidOK := false
		for _, line := range strings.Split(string(status), "\n") {
			if strings.HasPrefix(line, "Tgid:") {
				tgidOK = strings.TrimSpace(strings.TrimPrefix(line, "Tgid:")) == strconv.Itoa(input.PID)
			}
		}
		if !tgidOK {
			return fmt.Errorf("thread outside owned process")
		}
		threadIDs = append(threadIDs, tid)
		threadRecords[tid] = &threadIdentity{TID: tid, StartTimeTicks: start}

		seen := map[string]bool{}
		for _, function := range input.Functions {
			offset, e := strconv.ParseUint(strings.TrimPrefix(function.FileOffset, "0x"), 16, 64)
			if e != nil || offset >= uint64(len(data)) || function.Symbol == "" || seen[function.FileOffset] {
				return fmt.Errorf("invalid or duplicate entry offset")
			}
			seen[function.FileOffset] = true
			attr := perfAttr{Type: uint32(pmu), Size: uint32(unsafe.Sizeof(perfAttr{})), ReadFormat: 3, Flags: 1 | 32 | 64, Config1: uint64(uintptr(unsafe.Pointer(&path[0]))), Config2: offset}
			fd, _, errno := syscall.Syscall6(syscall.SYS_PERF_EVENT_OPEN, uintptr(unsafe.Pointer(&attr)), uintptr(tid), ^uintptr(0), ^uintptr(0), 8, 0)
			runtime.KeepAlive(path)
			if errno != 0 {
				return fmt.Errorf("kernel uprobe admission failed: %v", errno)
			}
			fds = append(fds, int(fd))
			if e := ioctl(int(fd), 0x2400); e != nil {
				return e
			}
		}
		return nil
	}
	if e = attachThread(input.PID); e != nil {
		return e
	}
	state, again, e := processState(input.PID)
	if e != nil || state != "T" || again != start {
		return fmt.Errorf("launcher identity changed before release")
	}
	mapsDigest, e := execIntegrityGate(input.PID, input.ExecPC, identity, input.WallMs)
	if e != nil {
		return e
	}
	// Every new thread remains in a kernel ptrace stop until its operator-owned counters are enabled.
	settled := false
	defer func() {
		if !settled {
			syscall.Kill(input.PID, syscall.SIGKILL)
		}
	}()
	threads := map[int]bool{input.PID: true}
	admitted := map[int]bool{input.PID: true}
	threadCount := 1
	if e = syscall.PtraceCont(input.PID, 0); e != nil {
		return e
	}
	deadline := time.Now().Add(time.Duration(input.WallMs) * time.Millisecond)
	for len(threads) > 0 {
		var status syscall.WaitStatus
		tid, e := syscall.Wait4(-1, &status, syscall.WNOHANG|0x40000000, nil)
		if e == syscall.EINTR {
			continue
		}
		if e != nil {
			return fmt.Errorf("thread lifecycle wait failed: %v", e)
		}
		if tid == 0 {
			if time.Now().After(deadline) {
				return fmt.Errorf("invocation deadline exceeded")
			}
			time.Sleep(time.Millisecond)
			continue
		}
		if status.Exited() || status.Signaled() {
			record := threadRecords[tid]
			if record == nil {
				return fmt.Errorf("unadmitted thread exit")
			}
			record.TerminalStatus = uint32(status)
			record.ExitObserved = true
			delete(threads, tid)
			continue
		}
		if !status.Stopped() {
			return fmt.Errorf("unknown thread lifecycle state")
		}
		if admitted[tid] && threadRecords[tid].ExitObserved {
			return fmt.Errorf("thread id reused within invocation")
		}
		if !admitted[tid] {
			if threadCount >= input.MaxThreads {
				return fmt.Errorf("observer thread admission ceiling exceeded")
			}
			if e = attachThread(tid); e != nil {
				return e
			}
			admitted[tid] = true
			threads[tid] = true
			threadCount++
		}
		event := uint32(status) >> 16
		signal := 0
		if event == 3 {
			var child uintptr
			_, _, errno := syscall.Syscall6(syscall.SYS_PTRACE, 0x4201, uintptr(tid), 0, uintptr(unsafe.Pointer(&child)), 0, 0)
			if errno != 0 || child < 1 {
				return fmt.Errorf("clone identity unavailable")
			}
			threads[int(child)] = true
		} else if event != 0 && event != 128 {
			return fmt.Errorf("unexpected target exec/process event")
		} else if event == 0 && status.StopSignal() != syscall.SIGSTOP {
			signal = int(status.StopSignal())
		}
		if e = syscall.PtraceCont(tid, signal); e != nil {
			return fmt.Errorf("thread release failed: %v", e)
		}
	}
	settled = true
	rows := []counter{}
	for i, fd := range fds {
		if e := ioctl(fd, 0x2401); e != nil {
			return fmt.Errorf("counter disable failed: %v", e)
		}
		var bytes [24]byte
		n, e := syscall.Read(fd, bytes[:])
		if e != nil || n != 24 {
			return fmt.Errorf("counter read incomplete")
		}
		row := counter{threadIDs[i/len(input.Functions)], input.Functions[i%len(input.Functions)].Symbol, input.Functions[i%len(input.Functions)].FileOffset, binary.LittleEndian.Uint64(bytes[0:8]), binary.LittleEndian.Uint64(bytes[8:16]), binary.LittleEndian.Uint64(bytes[16:24])}
		if row.TimeEnabledNs != row.TimeRunningNs {
			return fmt.Errorf("counter time was multiplexed or incomplete")
		}
		rows = append(rows, row)
	}
	for _, fd := range fds {
		if e := syscall.Close(fd); e != nil {
			return fmt.Errorf("event cleanup unconfirmed")
		}
	}
	fds = nil
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"initPid": input.InitPID, "initStartTimeTicks": initStart, "threadLimit": input.MaxThreads, "functionLimit": input.MaxFunctions, "threadLifecycles": threadRecords, "execMapsDigest": mapsDigest, "execIntegrityGate": "ptrace-exec-stop-sealed-inode-no-trusted-pc-alias", "kind": "WorldsNativeEntryCounters", "version": 1, "sessionId": input.SessionID, "pid": input.PID, "startTimeTicks": start, "executableDigest": input.ExecutableDigest, "device": identity.Dev, "inode": identity.Ino, "seals": seals, "uprobePmuType": pmu, "observerSourceDigest": input.ObserverSourceDigest, "functions": rows, "attachment": "before-initial-exec", "inheritance": "none-per-thread-clone-stop", "observedThreads": threadCount, "processExited": true, "eventFdsClosed": true, "scope": "process-invocation-function-entry", "causalCompleteness": false})
}
func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
