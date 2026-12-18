/// Query rewriter — fixes typos, expands abbreviations, normalizes text.
///
/// Uses edit distance (Levenshtein) for typo correction, not regex.
/// Preserves code identifiers (backticks, camelCase, snake_case).

use std::collections::HashMap;

/// Levenshtein edit distance between two strings.
fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let m = a.len();
    let n = b.len();

    if m == 0 {
        return n;
    }
    if n == 0 {
        return m;
    }

    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0; n + 1];

    for i in 1..=m {
        curr[0] = i;
        for j in 1..=n {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            curr[j] = (prev[j - 1] + cost)
                .min(prev[j] + 1)
                .min(curr[j - 1] + 1);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[n]
}

/// Common programming terms and their frequent misspellings.
/// Maps misspelling -> correct form. Used when edit distance 1-2 matches.
fn typo_dict() -> &'static HashMap<&'static str, &'static str> {
    static DICT: std::sync::OnceLock<HashMap<&'static str, &'static str>> =
        std::sync::OnceLock::new();
    DICT.get_or_init(|| {
        let mut m = HashMap::new();
        let pairs = [
            ("functoin", "function"),
            ("fucntion", "function"),
            ("fucnction", "function"),
            ("funciton", "function"),
            ("funtion", "function"),
            ("repostiory", "repository"),
            ("repositry", "repository"),
            ("repositiory", "repository"),
            ("repoistory", "repository"),
            ("implemntation", "implementation"),
            ("implmentation", "implementation"),
            ("implemenation", "implementation"),
            ("implements", "implementation"),
            ("configuartion", "configuration"),
            ("configration", "configuration"),
            ("configuaration", "configuration"),
            ("enviroment", "environment"),
            ("enviornment", "environment"),
            ("environement", "environment"),
            ("dependecies", "dependencies"),
            ("dependenices", "dependencies"),
            ("dependancies", "dependencies"),
            ("packge", "package"),
            ("pacakge", "package"),
            ("packgae", "package"),
            ("variabel", "variable"),
            ("varible", "variable"),
            ("varaible", "variable"),
            ("paramter", "parameter"),
            ("paramater", "parameter"),
            ("paramters", "parameters"),
            ("retrun", "return"),
            ("retrurn", "return"),
            ("retun", "return"),
            ("definiton", "definition"),
            ("defintion", "definition"),
            ("defininition", "definition"),
            ("declartion", "declaration"),
            ("decleration", "declaration"),
            ("implemnt", "implement"),
            ("implment", "implement"),
            ("implemen", "implement"),
            ("initalize", "initialize"),
            ("intialize", "initialize"),
            ("initailize", "initialize"),
            ("initalise", "initialize"),
            ("serilaize", "serialize"),
            ("serialise", "serialize"),
            ("deserilaize", "deserialize"),
            ("authenitcation", "authentication"),
            ("authenticaton", "authentication"),
            ("authroization", "authorization"),
            ("authorizaton", "authorization"),
            ("configuartion", "configuration"),
            ("configration", "configuration"),
            ("inteface", "interface"),
            ("interace", "interface"),
            ("interfce", "interface"),
            ("abstrat", "abstract"),
            ("abstarct", "abstract"),
            ("exteds", "extends"),
            ("extend", "extends"),
            ("overide", "override"),
            ("overrride", "override"),
            ("overrid", "override"),
            ("construtor", "constructor"),
            ("constructer", "constructor"),
            ("constrcutor", "constructor"),
            ("destrutor", "destructor"),
            ("destructer", "destructor"),
            ("iteraor", "iterator"),
            ("iteratr", "iterator"),
            ("iteraotr", "iterator"),
            ("excepton", "exception"),
            ("exeption", "exception"),
            ("excepion", "exception"),
            ("handeler", "handler"),
            ("handlr", "handler"),
            ("handelr", "handler"),
            ("callbak", "callback"),
            ("callbakc", "callback"),
            ("calllback", "callback"),
            ("asyncronous", "asynchronous"),
            ("asynchrnous", "asynchronous"),
            ("asynchoronous", "asynchronous"),
            ("synchrnous", "synchronous"),
            ("synchronus", "synchronous"),
            ("promise", "promise"),
            ("reslove", "resolve"),
            ("reolve", "resolve"),
            ("reject", "reject"),
            ("moduel", "module"),
            ("modle", "module"),
            ("import", "import"),
            ("improt", "import"),
            ("imprt", "import"),
            ("export", "export"),
            ("exprot", "export"),
            ("exprt", "export"),
            ("requre", "require"),
            ("requrie", "require"),
            ("reqire", "require"),
            ("componen", "component"),
            ("componet", "component"),
            ("compoent", "component"),
            ("propety", "property"),
            ("proprty", "property"),
            ("proeprty", "property"),
            ("methd", "method"),
            ("mehtod", "method"),
            ("metod", "method"),
            ("argumnet", "argument"),
            ("arguement", "argument"),
            ("retrun", "return"),
            ("retrurn", "return"),
            ("retun", "return"),
            ("clas", "class"),
            ("calss", "class"),
            ("clss", "class"),
            ("objet", "object"),
            ("objct", "object"),
            ("obect", "object"),
            ("arry", "array"),
            ("aray", "array"),
            ("arrray", "array"),
            ("strng", "string"),
            ("stirng", "string"),
            ("strnig", "string"),
            ("inteer", "integer"),
            ("intger", "integer"),
            ("booelan", "boolean"),
            ("boolen", "boolean"),
            ("bollean", "boolean"),
            ("nul", "null"),
            ("nulll", "null"),
            ("undefind", "undefined"),
            ("undefiend", "undefined"),
            ("undefned", "undefined"),
            ("refrence", "reference"),
            ("refernce", "reference"),
            ("referece", "reference"),
            ("poiner", "pointer"),
            ("poitner", "pointer"),
            ("pointr", "pointer"),
            ("allocaton", "allocation"),
            ("allocaiton", "allocation"),
            ("memroy", "memory"),
            ("memry", "memory"),
            ("mmeory", "memory"),
            ("algoritm", "algorithm"),
            ("algorith", "algorithm"),
            ("syntax", "syntax"),
            ("synatx", "syntax"),
            ("sytnax", "syntax"),
            ("semantc", "semantic"),
            ("semantci", "semantic"),
            ("semanitc", "semantic"),
            ("recursve", "recursive"),
            ("recursvie", "recursive"),
            ("recursive", "recursive"),
            ("iteraton", "iteration"),
            ("iteraion", "iteration"),
            ("iteratin", "iteration"),
            ("validaton", "validation"),
            ("validaiton", "validation"),
            ("validtion", "validation"),
            ("optmize", "optimize"),
            ("optmise", "optimize"),
            ("perfomance", "performance"),
            ("performace", "performance"),
            ("perfromance", "performance"),
            ("debuggng", "debugging"),
            ("debbuging", "debugging"),
            ("deubgging", "debugging"),
            ("testng", "testing"),
            ("testign", "testing"),
            ("tesitng", "testing"),
        ];
        for (k, v) in pairs {
            m.insert(k, v);
        }
        m
    })
}

/// Abbreviation expansions: short form -> full form.
fn abbrev_dict() -> &'static HashMap<&'static str, &'static str> {
    static DICT: std::sync::OnceLock<HashMap<&'static str, &'static str>> =
        std::sync::OnceLock::new();
    DICT.get_or_init(|| {
        let mut m = HashMap::new();
        let pairs = [
            ("fn", "function"),
            ("repo", "repository"),
            ("impl", "implementation"),
            ("cfg", "configuration"),
            ("config", "configuration"),
            ("env", "environment"),
            ("deps", "dependencies"),
            ("pkg", "package"),
            ("var", "variable"),
            ("param", "parameter"),
            ("params", "parameters"),
            ("arg", "argument"),
            ("args", "arguments"),
            ("ret", "return"),
            ("def", "definition"),
            ("decl", "declaration"),
            ("init", "initialize"),
            ("auth", "authentication"),
            ("authz", "authorization"),
            ("intf", "interface"),
            ("abs", "abstract"),
            ("ctor", "constructor"),
            ("dtor", "destructor"),
            ("iter", "iterator"),
            ("exc", "exception"),
            ("hdlr", "handler"),
            ("cb", "callback"),
            ("mod", "module"),
            ("imp", "import"),
            ("exp", "export"),
            ("req", "require"),
            ("comp", "component"),
            ("prop", "property"),
            ("props", "properties"),
            ("meth", "method"),
            ("obj", "object"),
            ("arr", "array"),
            ("str", "string"),
            ("int", "integer"),
            ("bool", "boolean"),
            ("ref", "reference"),
            ("ptr", "pointer"),
            ("alloc", "allocation"),
            ("mem", "memory"),
            ("algo", "algorithm"),
            ("syn", "syntax"),
            ("sem", "semantic"),
            ("rec", "recursive"),
            ("iter", "iteration"),
            ("val", "validation"),
            ("opt", "optimize"),
            ("perf", "performance"),
            ("dbg", "debugging"),
            ("test", "testing"),
        ];
        for (k, v) in pairs {
            m.insert(k, v);
        }
        m
    })
}

/// Check if a word looks like a code identifier (camelCase, snake_case, or in backticks).
fn is_code_identifier(word: &str) -> bool {
    if word.is_empty() {
        return false;
    }
    // camelCase: starts lower, has uppercase inside
    let has_upper = word.chars().any(|c| c.is_uppercase());
    let has_lower = word.chars().any(|c| c.is_lowercase());
    if has_upper && has_lower && word.chars().next().map(|c| c.is_lowercase()).unwrap_or(false) {
        return true;
    }
    // snake_case
    if word.contains('_') && word.chars().all(|c| c.is_alphanumeric() || c == '_') {
        return true;
    }
    // SCREAMING_SNAKE
    if word.contains('_') && word.chars().all(|c| c.is_uppercase() || c == '_') {
        return true;
    }
    false
}

/// Extract backtick-delimited segments and replace with placeholders.
/// Returns (modified_string, vec of extracted segments).
fn extract_backticks(s: &str) -> (String, Vec<String>) {
    let mut result = String::with_capacity(s.len());
    let mut extracted = Vec::new();
    let mut i = 0;
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();

    while i < n {
        if chars[i] == '`' {
            i += 1;
            let start = i;
            while i < n && chars[i] != '`' {
                i += 1;
            }
            let content: String = chars[start..i].iter().collect();
            extracted.push(content.clone());
            result.push_str(&format!("{{{{WRKR_BT_{}}}}}", extracted.len() - 1));
            if i < n {
                i += 1; // skip closing backtick
            }
        } else {
            result.push(chars[i]);
            i += 1;
        }
    }
    (result, extracted)
}

/// Restore backtick segments into the string.
fn restore_backticks(s: &str, extracted: &[String]) -> String {
    let mut result = s.to_string();
    for (i, content) in extracted.iter().enumerate() {
            let placeholder = format!("{{{{WRKR_BT_{}}}}}", i);
        result = result.replace(&placeholder, &format!("`{}`", content));
    }
    result
}

pub struct Rewriter;

impl Rewriter {
    /// Rewrite the prompt: fix typos, expand abbreviations, normalize whitespace,
    /// preserve code identifiers, deduplicate repeated phrases.
    pub fn rewrite(prompt: &str) -> String {
        // Preserve backtick content
        let (work, extracted) = extract_backticks(prompt);

        // Normalize whitespace
        let normalized = work
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");

        let typo_dict = typo_dict();
        let abbrev_dict = abbrev_dict();
        let correct_terms: std::collections::HashSet<&'static str> =
            typo_dict.values().copied().collect();

        let words: Vec<&str> = normalized.split_whitespace().collect();
        let mut out = String::with_capacity(normalized.len());

        for word in &words {
            let mut rewritten = *word;

            // Skip placeholders (our backtick content)
            if word.contains("WRKR_BT_") {
                out.push_str(word);
                out.push(' ');
                continue;
            }

            // Skip code identifiers (camelCase, snake_case)
            if is_code_identifier(word) {
                out.push_str(word);
                out.push(' ');
                continue;
            }

            let lower = word.to_lowercase();

            // 1. Exact typo match
            if let Some(&correct) = typo_dict.get(lower.as_str()) {
                rewritten = correct;
            } else {
                // 2. Edit distance 1-2 against known correct terms
                let mut best: Option<(&'static str, usize)> = None;
                for correct in &correct_terms {
                    let d = levenshtein(&lower, correct);
                    if d >= 1 && d <= 2 && lower.len() >= 3 {
                        if best.map_or(true, |(_, bd)| d < bd) {
                            best = Some((*correct, d));
                        }
                    }
                }
                if let Some((correct, _)) = best {
                    rewritten = correct;
                } else if let Some(&expanded) = abbrev_dict.get(lower.as_str()) {
                    // 3. Abbreviation expansion
                    rewritten = expanded;
                }
            }

            out.push_str(rewritten);
            out.push(' ');
        }

        let mut result = out.trim().to_string();

        // 4. Deduplicate repeated phrases
        result = deduplicate_phrases(&result);

        // Restore backtick content
        result = restore_backticks(&result, &extracted);

        result
    }
}

/// Remove duplicate phrases. Keeps the more specific (longer) one when one contains the other.
fn deduplicate_phrases(s: &str) -> String {
    let sentences: Vec<String> = s
        .split(|c| c == '.' || c == '!' || c == '?' || c == '\n')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    let mut kept: Vec<String> = Vec::new();
    for sent in sentences {
        let key = sent.to_lowercase();
        let mut merged = false;
        for kept_sent in kept.iter_mut() {
            let kept_key = kept_sent.to_lowercase();
            if key == kept_key {
                merged = true;
                break;
            }
            if key.contains(&kept_key) {
                *kept_sent = sent.clone();
                merged = true;
                break;
            }
            if kept_key.contains(&key) {
                merged = true;
                break;
            }
        }
        if !merged {
            kept.push(sent);
        }
    }

    kept.join(". ").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passthrough_basic() {
        let input = "fix the watcher bug in SemanticIndex";
        let out = Rewriter::rewrite(input);
        assert!(out.contains("SemanticIndex")); // preserved
        assert!(out.contains("fix"));
    }

    #[test]
    fn typo_correction() {
        assert_eq!(
            Rewriter::rewrite("functoin foo"),
            "function foo"
        );
        assert_eq!(
            Rewriter::rewrite("repostiory"),
            "repository"
        );
    }

    #[test]
    fn abbreviation_expansion() {
        assert_eq!(
            Rewriter::rewrite("the fn should"),
            "the function should"
        );
        assert_eq!(
            Rewriter::rewrite("repo config"),
            "repository configuration"
        );
    }

    #[test]
    fn whitespace_normalization() {
        let input = "  multiple   spaces   ";
        let out = Rewriter::rewrite(input);
        assert_eq!(out, "multiple spaces");
    }

    #[test]
    fn preserve_camel_case() {
        let input = "fix getUserId";
        let out = Rewriter::rewrite(input);
        assert!(out.contains("getUserId"));
    }

    #[test]
    fn preserve_snake_case() {
        let input = "check user_name";
        let out = Rewriter::rewrite(input);
        assert!(out.contains("user_name"));
    }

    #[test]
    fn levenshtein_distance() {
        assert_eq!(levenshtein("foo", "foo"), 0);
        assert_eq!(levenshtein("foo", "bar"), 3);
        assert!(levenshtein("functoin", "function") <= 2);
    }
}
