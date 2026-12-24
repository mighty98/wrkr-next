//! Java by its types: a request value followed through controllers, services, getters, records,
//! builders, lambdas and stored rows, and the types that cannot carry an attack.

use wrkr_security::{scan, Options};

fn found(name: &str, files: &[(&str, &str)]) -> Vec<(String, String, u32)> {
    let dir = std::env::temp_dir().join(format!("wrkr-java-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    for (f, t) in files {
        let p = dir.join(f);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, t).unwrap();
    }
    let mut o = Options::new(dir.clone());
    o.deps = false;
    o.offline = true;
    let r = scan(&o).expect("scan");
    let _ = std::fs::remove_dir_all(&dir);
    let mut v: Vec<_> = r.findings.iter().map(|f| (f.rule.clone(), f.file.clone(), f.line)).collect();
    v.sort();
    v
}

fn has(v: &[(String, String, u32)], rule: &str, file: &str) -> bool {
    v.iter().any(|(r, f, _)| r == rule && f == file)
}

const CONTROLLER: &str = "package shop.web;\nimport shop.service.OrderService;\n@RestController\npublic class OrderController {\n  private final OrderService orders;\n  @GetMapping(\"/x\")\n  public String x(@RequestParam String q, @RequestParam Long id, SearchForm form) {\n    orders.byName(q);\n    orders.byId(id);\n    return orders.byForm(form);\n  }\n}\n";

#[test]
fn a_service_is_found_by_its_type_and_a_number_carries_no_sql() {
    let service = "package shop.service;\npublic interface OrderService { String byName(String a); String byId(Long a); String byForm(shop.web.SearchForm f); }\n";
    let one = "package shop.service;\npublic class OrderServiceImpl implements OrderService {\n  private final JdbcTemplate jdbc;\n  public String byName(String a) {\n    return jdbc.queryForObject(\"select n from o where n = '\" + a + \"'\", String.class);\n  }\n  public String byId(Long a) {\n    return jdbc.queryForObject(\"select n from o where id = \" + a, String.class);\n  }\n  public String byForm(shop.web.SearchForm f) {\n    return jdbc.queryForObject(\"select n from o where n = '\" + f.getTerm() + \"' and p = \" + f.getPage(), String.class);\n  }\n}\n";
    let form = "package shop.web;\npublic class SearchForm {\n  private String term;\n  private int page;\n  public String getTerm() { return term; }\n  public int getPage() { return page; }\n}\n";
    // others of the same name, that must not take part
    let other = "package shop.log;\npublic class Names { private JdbcTemplate jdbc; public String byName(String a) { return jdbc.queryForObject(\"select 1 \" + a, String.class); } public String byId(Long a) { return null; } }\n";
    let v = found("service", &[("OrderController.java", CONTROLLER), ("OrderService.java", service), ("OrderServiceImpl.java", one), ("SearchForm.java", form), ("Names.java", other)]);
    let sql: Vec<_> = v.iter().filter(|(r, _, _)| r == "sql-injection").map(|(_, f, _)| f.as_str()).collect();
    assert!(!sql.is_empty(), "{v:?}");
    assert!(sql.iter().all(|f| *f != "Names.java"), "{v:?}");
    let ids = v.iter().filter(|(r, f, l)| r == "sql-injection" && (f == "OrderServiceImpl.java" && *l == 8 || f == "OrderController.java" && *l == 9)).count();
    assert_eq!(ids, 0, "a Long is not SQL: {v:?}");
    assert!(v.iter().any(|(r, f, l)| r == "sql-injection" && (f == "OrderServiceImpl.java" && *l == 11 || f == "OrderController.java" && *l == 10)), "through the form's getter: {v:?}");
}

#[test]
fn a_record_keeps_its_fields_apart() {
    let c = "import java.nio.file.*;\nrecord Upload(String name, String note) {}\n@RestController class C {\n  @PostMapping(\"/u\") void u(@RequestParam String n) throws Exception {\n    var up = new Upload(\"fixed.txt\", n);\n    Files.readString(Path.of(\"/data\", up.name()));\n  }\n  @PostMapping(\"/v\") void v(@RequestParam String n) throws Exception {\n    var up = new Upload(n, \"x\");\n    Files.readString(Path.of(\"/data\", up.name()));\n  }\n}\n";
    let v = found("record", &[("C.java", c)]);
    let lines: Vec<u32> = v.iter().filter(|(r, _, _)| r == "path-traversal").map(|(_, _, l)| *l).collect();
    assert!(lines.contains(&10) && !lines.contains(&6), "{v:?}");
}

#[test]
fn a_lambda_sees_what_surrounds_it() {
    let c = "import org.mvel2.MVEL;\n@RestController class C {\n  private final Users users;\n  @PostMapping(\"/u\") Mono<Object> u(@RequestParam String rule) {\n    return users.current().map(user -> MVEL.eval(rule, user));\n  }\n}\n";
    assert!(has(&found("lambda", &[("C.java", c)]), "code-injection", "C.java"));
}

#[test]
fn a_stored_column_is_read_back_and_an_id_is_not() {
    let entity = "package a;\n@Entity public class Hook {\n  @Id private Long id;\n  private String url;\n  private Long owner;\n  public String getUrl() { return url; }\n  public void setUrl(String u) { this.url = u; }\n}\n";
    let repo = "package a;\npublic interface HookRepository extends JpaRepository<Hook, Long> {}\n";
    let c = "package a;\n@RestController class C {\n  private HookRepository hooks;\n  @PostMapping(\"/h\") void add(@RequestParam String url) {\n    Hook h = new Hook();\n    h.setUrl(url);\n    hooks.save(h);\n  }\n}\n";
    let job = "package a;\nclass Job {\n  private HookRepository hooks;\n  private RestTemplate rest;\n  void run() {\n    for (Hook h : hooks.findAll()) {\n      rest.postForEntity(h.getUrl(), null, String.class);\n    }\n  }\n}\n";
    assert!(has(&found("stored", &[("Hook.java", entity), ("HookRepository.java", repo), ("C.java", c), ("Job.java", job)]), "ssrf", "Job.java"));
    // nobody writes the column from a request
    let quiet = c.replace("h.setUrl(url)", "h.setUrl(\"https://a.example/x\")");
    assert!(!has(&found("quiet", &[("Hook.java", entity), ("HookRepository.java", repo), ("C.java", &quiet), ("Job.java", job)]), "ssrf", "Job.java"));
}

#[test]
fn redirects_are_judged_by_what_is_fixed_in_front() {
    let c = "@Controller class C {\n  @GetMapping(\"/a\") String a(@RequestParam String next) {\n    return \"redirect:\" + next;\n  }\n  @GetMapping(\"/b\") String b(@RequestParam String id) {\n    return \"redirect:/orders/\" + id;\n  }\n}\n";
    let v = found("redirect", &[("C.java", c)]);
    let lines: Vec<u32> = v.iter().filter(|(r, _, _)| r == "open-redirect").map(|(_, _, l)| *l).collect();
    assert_eq!(lines, vec![3], "{v:?}");
}

#[test]
fn an_action_gets_its_fields_from_the_request() {
    let a = "import com.opensymphony.xwork2.ActionSupport;\npublic class Find extends ActionSupport {\n  private String login;\n  private EntityManager entityManager;\n  public void setLogin(String login) { this.login = login; }\n  public String getLogin() { return login; }\n  public String execute() {\n    entityManager.createQuery(\"SELECT u FROM User u WHERE u.login = '\" + getLogin() + \"'\");\n    return SUCCESS;\n  }\n}\n";
    assert!(has(&found("struts", &[("Find.java", a)]), "sql-injection", "Find.java"));
}

#[test]
fn a_page_prints_what_it_was_asked() {
    let p = "<%@ page language=\"java\" %>\n<html>\n<b><%= request.getParameter(\"q\") %></b>\n<c:out value=\"${param.safe}\"/>\n<i>${param.raw}</i>\n</html>\n";
    let v = found("jsp", &[("find.jsp", p)]);
    let lines: Vec<u32> = v.iter().filter(|(r, _, _)| r == "xss").map(|(_, _, l)| *l).collect();
    assert_eq!(lines, vec![3, 5], "{v:?}");
}

#[test]
fn a_password_check_that_counts_its_failures_is_fine() {
    let open = "@RestController class C {\n  private PasswordEncoder encoder;\n  private Users users;\n  @PostMapping(\"/login\") String in(@RequestParam String name, @RequestParam String password) {\n    User u = users.byName(name);\n    if (!encoder.matches(password, u.getHash())) {\n      return \"no\";\n    }\n    return \"yes\";\n  }\n}\n";
    let v = found("signin", &[("C.java", open)]);
    assert!(has(&v, "unlimited-signin", "C.java"), "{v:?}");
    let counted = open.replace("      return \"no\";", "      u.setFailed(u.getFailed() + 1);\n      return \"no\";");
    let v = found("counted", &[("C.java", &counted)]);
    assert!(!has(&v, "unlimited-signin", "C.java"), "{v:?}");
}
