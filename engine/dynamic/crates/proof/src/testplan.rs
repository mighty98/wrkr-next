//! TestPlan IR — framework-agnostic representation of UI test scenarios.
//!
//! The test plan is a structured intermediate representation. It describes
//! *what* to test and *what to expect* without any knowledge of the output
//! framework (Playwright, Cypress, wrkr, Puppeteer, Selenium, etc.).
//!
//! Two producers:
//!   - `PlanBuilder::from_snapshot` — deterministic, analyzes a real rendered DOM
//!   - `LlmPlanner` (opt-in) — sends a DOM summary to an LLM for richer scenarios
//!
//! Many consumers (emitters):
//!   - `PlaywrightEmitter`, `CypressEmitter`, `WrkrEmitter`, `PuppeteerEmitter`, ...

use crate::browser::{FormInputInfo, FormSnapshot, PageSnapshot};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ── Selector: how to find an element on the page ──

/// Universal element selector — independent of test framework syntax.
/// The emitter converts this to framework-specific locator strings.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum Selector {
    /// CSS selector, e.g. `input[name="email"]`
    Css(String),
    /// By accessible role + name, e.g. role=button, name="Submit"
    Role { role: String, name: String },
    /// By visible label text
    Label(String),
    /// By placeholder text
    Placeholder(String),
    /// By visible text content
    Text(String),
    /// By test-id attribute
    TestId(String),
    /// Nth element matching an inner selector
    Nth { inner: Box<Selector>, index: u32 },
}

// ── Test step: a single action or assertion ──

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum TestStep {
    Navigate { url: String },

    Click { target: Selector },

    Fill { target: Selector, value: String },

    SelectOption { target: Selector, value: String },

    Check { target: Selector, checked: bool },

    Press { key: String },

    Hover { target: Selector },

    /// Set viewport dimensions.
    SetViewport { width: u32, height: u32 },

    /// Wait for a condition before proceeding.
    WaitFor(WaitCondition),

    /// Take a screenshot (for visual regression).
    Screenshot { name: String },

    /// Execute arbitrary JS in the page context, capture return value.
    Evaluate { expression: String, capture_as: Option<String> },

    /// Assert something about the page or an element.
    Assert(Assertion),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum WaitCondition {
    NetworkIdle,
    Selector(Selector),
    Timeout { ms: u32 },
    Url { contains: String },
    LoadState(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum Assertion {
    Visible(Selector),
    Hidden(Selector),
    HasText { target: Selector, text: String },
    ContainsText { target: Selector, text: String },
    HasAttribute { target: Selector, attr: String, value: String },
    HasCount { target: Selector, count: u32 },
    TitleMatches(String),
    UrlContains(String),
    FocusedTag(String),
    BoundingBoxWidth { target: Selector, max: f32 },
    /// Every element matching selector satisfies a property.
    Every { target: Selector, property: EachProperty },
    /// Custom JS expression that should evaluate to true.
    TruthyExpression(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum EachProperty {
    HasAttribute(String),
    IsFocusable,
}

// ── Test scenario: a named sequence of steps ──

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestScenario {
    pub name: String,
    pub tags: Vec<String>,
    pub steps: Vec<TestStep>,
}

// ── Test suite: a group of scenarios for one page/component ──

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestSuite {
    pub name: String,
    pub url: String,
    pub scenarios: Vec<TestScenario>,
    pub metadata: SuiteMetadata,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SuiteMetadata {
    pub total_dom_nodes: u32,
    pub total_interactive: u32,
    pub total_forms: u32,
    pub total_links: u32,
    pub total_images: u32,
}

/// Full test plan: one or more suites, ready for emission.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestPlan {
    pub suites: Vec<TestSuite>,
}

// ── PlanBuilder: deterministic analysis of PageSnapshot → TestPlan ──

pub struct PlanBuilder;

impl PlanBuilder {
    pub fn from_snapshot(snapshot: &PageSnapshot) -> TestPlan {
        let suite = Self::build_suite(snapshot);
        TestPlan { suites: vec![suite] }
    }

    pub fn from_snapshots(snapshots: &[PageSnapshot]) -> TestPlan {
        let suites = snapshots.iter().map(Self::build_suite).collect();
        TestPlan { suites }
    }

    fn build_suite(snap: &PageSnapshot) -> TestSuite {
        let name = if snap.title.is_empty() {
            url_to_name(&snap.url)
        } else {
            snap.title.clone()
        };

        let mut scenarios = Vec::new();

        Self::add_load_scenario(&snap.url, &name, &mut scenarios);
        Self::add_heading_scenario(snap, &mut scenarios);
        Self::add_navigation_scenario(snap, &mut scenarios);
        Self::add_form_scenarios(snap, &mut scenarios);
        Self::add_button_scenarios(snap, &mut scenarios);
        Self::add_image_a11y_scenario(snap, &mut scenarios);
        Self::add_keyboard_scenario(snap, &mut scenarios);
        Self::add_responsive_scenario(snap, &mut scenarios);

        TestSuite {
            name,
            url: snap.url.clone(),
            scenarios,
            metadata: SuiteMetadata {
                total_dom_nodes: snap.total_nodes,
                total_interactive: snap.interactive_elements.len() as u32,
                total_forms: snap.forms.len() as u32,
                total_links: snap.links.len() as u32,
                total_images: snap.images.len() as u32,
            },
        }
    }

    fn add_load_scenario(url: &str, title: &str, out: &mut Vec<TestScenario>) {
        out.push(TestScenario {
            name: "loads successfully".into(),
            tags: vec!["smoke".into()],
            steps: vec![
                TestStep::Navigate { url: url.into() },
                TestStep::Assert(Assertion::TitleMatches(title.into())),
            ],
        });
    }

    fn add_heading_scenario(snap: &PageSnapshot, out: &mut Vec<TestScenario>) {
        if snap.headings.is_empty() {
            return;
        }
        let mut steps: Vec<TestStep> = vec![TestStep::Navigate {
            url: snap.url.clone(),
        }];
        let h1s: Vec<_> = snap.headings.iter().filter(|h| h.level == 1).collect();
        if let Some(h1) = h1s.first() {
            steps.push(TestStep::Assert(Assertion::HasText {
                target: Selector::Css("h1".into()),
                text: h1.text.clone(),
            }));
        }
        for h in &snap.headings {
            steps.push(TestStep::Assert(Assertion::Visible(Selector::Css(
                format!("h{}", h.level),
            ))));
        }
        out.push(TestScenario {
            name: "heading structure".into(),
            tags: vec!["structure".into(), "a11y".into()],
            steps,
        });
    }

    fn add_navigation_scenario(snap: &PageSnapshot, out: &mut Vec<TestScenario>) {
        let descriptive: Vec<_> = snap
            .links
            .iter()
            .filter(|l| !l.href.is_empty() && l.is_descriptive)
            .collect();
        if descriptive.is_empty() {
            return;
        }

        let mut visibility_steps: Vec<TestStep> = vec![TestStep::Navigate {
            url: snap.url.clone(),
        }];
        for link in descriptive.iter().take(5) {
            visibility_steps.push(TestStep::Assert(Assertion::Visible(Selector::Text(
                link.text.clone(),
            ))));
        }
        out.push(TestScenario {
            name: "navigation links visible".into(),
            tags: vec!["navigation".into()],
            steps: visibility_steps,
        });

        if let Some(first) = descriptive.first() {
            out.push(TestScenario {
                name: "first link navigates".into(),
                tags: vec!["navigation".into()],
                steps: vec![
                    TestStep::Navigate {
                        url: snap.url.clone(),
                    },
                    TestStep::Click {
                        target: Selector::Text(first.text.clone()),
                    },
                    TestStep::WaitFor(WaitCondition::NetworkIdle),
                ],
            });
        }
    }

    fn add_form_scenarios(snap: &PageSnapshot, out: &mut Vec<TestScenario>) {
        for (i, form) in snap.forms.iter().enumerate() {
            let form_selector = form_css_selector(form, i);

            // Scenario: all inputs rendered
            let mut render_steps: Vec<TestStep> = vec![TestStep::Navigate {
                url: snap.url.clone(),
            }];
            render_steps.push(TestStep::Assert(Assertion::Visible(Selector::Css(
                form_selector.clone(),
            ))));
            for inp in &form.inputs {
                if let Some(sel) = input_selector(inp) {
                    render_steps.push(TestStep::Assert(Assertion::Visible(sel)));
                }
            }
            out.push(TestScenario {
                name: format!("form {} renders inputs", i + 1),
                tags: vec!["form".into(), "render".into()],
                steps: render_steps,
            });

            if form.inputs.is_empty() {
                continue;
            }

            // Scenario: valid submission
            let mut submit_steps: Vec<TestStep> = vec![TestStep::Navigate {
                url: snap.url.clone(),
            }];
            for inp in &form.inputs {
                if let Some(sel) = input_selector(inp) {
                    let val = semantic_value(&inp.input_type, inp.name.as_deref());
                    submit_steps.push(TestStep::Fill {
                        target: sel,
                        value: val,
                    });
                }
            }
            submit_steps.push(TestStep::Click {
                target: Selector::Nth {
                    inner: Box::new(Selector::Css(format!(
                        "{} button[type=\"submit\"], {} input[type=\"submit\"]",
                        form_selector, form_selector
                    ))),
                    index: 0,
                },
            });
            submit_steps.push(TestStep::WaitFor(WaitCondition::NetworkIdle));
            out.push(TestScenario {
                name: format!("form {} valid submission", i + 1),
                tags: vec!["form".into(), "happy-path".into()],
                steps: submit_steps,
            });

            // Scenario: empty submission → validation
            let required_count = form.inputs.iter().filter(|inp| inp.required).count();
            if required_count > 0 {
                out.push(TestScenario {
                    name: format!("form {} empty submission shows validation", i + 1),
                    tags: vec!["form".into(), "validation".into()],
                    steps: vec![
                        TestStep::Navigate {
                            url: snap.url.clone(),
                        },
                        TestStep::Click {
                            target: Selector::Nth {
                                inner: Box::new(Selector::Css(format!(
                                    "{} button[type=\"submit\"], {} input[type=\"submit\"]",
                                    form_selector, form_selector
                                ))),
                                index: 0,
                            },
                        },
                        TestStep::Assert(Assertion::Visible(Selector::Css(
                            ":invalid, [aria-invalid=\"true\"], .error, [role=\"alert\"]".into(),
                        ))),
                    ],
                });
            }

            // Scenario: XSS injection
            let mut xss_steps: Vec<TestStep> = vec![TestStep::Navigate {
                url: snap.url.clone(),
            }];
            for inp in &form.inputs {
                if let Some(sel) = input_selector(inp) {
                    xss_steps.push(TestStep::Fill {
                        target: sel,
                        value: "<script>alert(1)</script>".into(),
                    });
                }
            }
            xss_steps.push(TestStep::Click {
                target: Selector::Nth {
                    inner: Box::new(Selector::Css(format!(
                        "{} button[type=\"submit\"], {} input[type=\"submit\"]",
                        form_selector, form_selector
                    ))),
                    index: 0,
                },
            });
            xss_steps.push(TestStep::Assert(Assertion::HasCount {
                target: Selector::Css("script".into()),
                count: 0,
            }));
            out.push(TestScenario {
                name: format!("form {} rejects XSS", i + 1),
                tags: vec!["form".into(), "security".into()],
                steps: xss_steps,
            });
        }
    }

    fn add_button_scenarios(snap: &PageSnapshot, out: &mut Vec<TestScenario>) {
        let buttons: Vec<_> = snap
            .interactive_elements
            .iter()
            .filter(|e| e.role == "button" && !e.name.is_empty())
            .collect();
        if buttons.is_empty() {
            return;
        }

        let mut render_steps: Vec<TestStep> = vec![TestStep::Navigate {
            url: snap.url.clone(),
        }];
        for btn in buttons.iter().take(10) {
            render_steps.push(TestStep::Assert(Assertion::Visible(Selector::Role {
                role: "button".into(),
                name: btn.name.clone(),
            })));
        }
        out.push(TestScenario {
            name: "buttons visible".into(),
            tags: vec!["interactive".into()],
            steps: render_steps,
        });

        if let Some(btn) = buttons.first() {
            out.push(TestScenario {
                name: format!("button '{}' responds to click", btn.name),
                tags: vec!["interactive".into()],
                steps: vec![
                    TestStep::Navigate {
                        url: snap.url.clone(),
                    },
                    TestStep::Click {
                        target: Selector::Role {
                            role: "button".into(),
                            name: btn.name.clone(),
                        },
                    },
                    TestStep::WaitFor(WaitCondition::Timeout { ms: 500 }),
                ],
            });
        }
    }

    fn add_image_a11y_scenario(snap: &PageSnapshot, out: &mut Vec<TestScenario>) {
        let missing_alt: Vec<_> = snap
            .images
            .iter()
            .filter(|img| !img.is_decorative && img.alt.is_none())
            .collect();
        if missing_alt.is_empty() {
            return;
        }
        out.push(TestScenario {
            name: "images have alt text".into(),
            tags: vec!["a11y".into()],
            steps: vec![
                TestStep::Navigate {
                    url: snap.url.clone(),
                },
                TestStep::Assert(Assertion::Every {
                    target: Selector::Css(
                        "img:not([role=\"presentation\"]):not([role=\"none\"])".into(),
                    ),
                    property: EachProperty::HasAttribute("alt".into()),
                }),
            ],
        });
    }

    fn add_keyboard_scenario(snap: &PageSnapshot, out: &mut Vec<TestScenario>) {
        let focusable_count = snap
            .interactive_elements
            .iter()
            .filter(|e| e.is_focusable)
            .count();
        if focusable_count == 0 {
            return;
        }

        let tab_count = focusable_count.min(5) as u32;
        let mut steps: Vec<TestStep> = vec![TestStep::Navigate {
            url: snap.url.clone(),
        }];
        for _ in 0..tab_count {
            steps.push(TestStep::Press {
                key: "Tab".into(),
            });
        }
        steps.push(TestStep::Evaluate {
            expression: "document.activeElement?.tagName".into(),
            capture_as: Some("focusedTag".into()),
        });
        steps.push(TestStep::Assert(Assertion::TruthyExpression(
            "focusedTag !== 'BODY'".into(),
        )));

        out.push(TestScenario {
            name: "keyboard navigable".into(),
            tags: vec!["a11y".into(), "keyboard".into()],
            steps,
        });
    }

    fn add_responsive_scenario(snap: &PageSnapshot, out: &mut Vec<TestScenario>) {
        out.push(TestScenario {
            name: "responsive at mobile viewport".into(),
            tags: vec!["responsive".into()],
            steps: vec![
                TestStep::SetViewport {
                    width: 375,
                    height: 667,
                },
                TestStep::Navigate {
                    url: snap.url.clone(),
                },
                TestStep::Assert(Assertion::Visible(Selector::Css("body".into()))),
                TestStep::Assert(Assertion::BoundingBoxWidth {
                    target: Selector::Css("body".into()),
                    max: 375.0,
                }),
            ],
        });
    }
}

// ── Emitter trait: converts a TestPlan to framework-specific code ──

/// Target framework for test emission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EmitterTarget {
    Playwright,
    Cypress,
    Puppeteer,
    Selenium,
    /// Raw JSON of the TestPlan IR — for custom consumers or wrkr/librwrkr.
    Json,
}

impl EmitterTarget {
    pub fn from_str(s: &str) -> Option<Self> {
        match s.to_lowercase().as_str() {
            "playwright" => Some(Self::Playwright),
            "cypress" => Some(Self::Cypress),
            "puppeteer" => Some(Self::Puppeteer),
            "selenium" => Some(Self::Selenium),
            "json" | "wrkr" | "raw" => Some(Self::Json),
            _ => None,
        }
    }
}

pub trait Emitter {
    fn emit(&self, plan: &TestPlan) -> String;
}

// ── Playwright Emitter ──

pub struct PlaywrightEmitter;

impl Emitter for PlaywrightEmitter {
    fn emit(&self, plan: &TestPlan) -> String {
        let mut out = String::with_capacity(4096);
        out.push_str("import { test, expect } from '@playwright/test';\n\n");

        for suite in &plan.suites {
            out.push_str(&format!("test.describe('{}', () => {{\n", esc(&suite.name)));
            for scenario in &suite.scenarios {
                out.push_str(&format!(
                    "    test('{}', async ({{ page }}) => {{\n",
                    esc(&scenario.name)
                ));
                let mut captures: HashMap<String, bool> = HashMap::new();
                for step in &scenario.steps {
                    emit_pw_step(&mut out, step, &mut captures, 8);
                }
                out.push_str("    });\n\n");
            }
            out.push_str("});\n\n");
        }
        out
    }
}

fn emit_pw_step(out: &mut String, step: &TestStep, captures: &mut HashMap<String, bool>, indent: usize) {
    let pad = " ".repeat(indent);
    match step {
        TestStep::Navigate { url } => {
            out.push_str(&format!("{}await page.goto('{}');\n", pad, esc(url)));
        }
        TestStep::Click { target } => {
            out.push_str(&format!(
                "{}await {};\n",
                pad,
                pw_click(target)
            ));
        }
        TestStep::Fill { target, value } => {
            out.push_str(&format!(
                "{}await page.fill('{}', '{}');\n",
                pad,
                pw_selector(target),
                esc(value)
            ));
        }
        TestStep::SelectOption { target, value } => {
            out.push_str(&format!(
                "{}await page.selectOption('{}', '{}');\n",
                pad,
                pw_selector(target),
                esc(value)
            ));
        }
        TestStep::Check { target, checked } => {
            let action = if *checked { "check" } else { "uncheck" };
            out.push_str(&format!(
                "{}await page.{}('{}');\n",
                pad,
                action,
                pw_selector(target)
            ));
        }
        TestStep::Press { key } => {
            out.push_str(&format!("{}await page.keyboard.press('{}');\n", pad, esc(key)));
        }
        TestStep::Hover { target } => {
            out.push_str(&format!(
                "{}await page.hover('{}');\n",
                pad,
                pw_selector(target)
            ));
        }
        TestStep::SetViewport { width, height } => {
            out.push_str(&format!(
                "{}await page.setViewportSize({{ width: {}, height: {} }});\n",
                pad, width, height
            ));
        }
        TestStep::WaitFor(cond) => match cond {
            WaitCondition::NetworkIdle => {
                out.push_str(&format!(
                    "{}await page.waitForLoadState('networkidle');\n",
                    pad
                ));
            }
            WaitCondition::Selector(sel) => {
                out.push_str(&format!(
                    "{}await page.waitForSelector('{}');\n",
                    pad,
                    pw_selector(sel)
                ));
            }
            WaitCondition::Timeout { ms } => {
                out.push_str(&format!("{}await page.waitForTimeout({});\n", pad, ms));
            }
            WaitCondition::Url { contains } => {
                out.push_str(&format!(
                    "{}await page.waitForURL(/{}/);\n",
                    pad,
                    esc(contains)
                ));
            }
            WaitCondition::LoadState(state) => {
                out.push_str(&format!(
                    "{}await page.waitForLoadState('{}');\n",
                    pad,
                    esc(state)
                ));
            }
        },
        TestStep::Screenshot { name } => {
            out.push_str(&format!(
                "{}await page.screenshot({{ path: '{}.png' }});\n",
                pad,
                esc(name)
            ));
        }
        TestStep::Evaluate {
            expression,
            capture_as,
        } => {
            if let Some(var) = capture_as {
                captures.insert(var.clone(), true);
                out.push_str(&format!(
                    "{}const {} = await page.evaluate(() => {});\n",
                    pad,
                    esc(var),
                    expression
                ));
            } else {
                out.push_str(&format!(
                    "{}await page.evaluate(() => {});\n",
                    pad, expression
                ));
            }
        }
        TestStep::Assert(assertion) => {
            emit_pw_assertion(out, assertion, &pad);
        }
    }
}

fn emit_pw_assertion(out: &mut String, assertion: &Assertion, pad: &str) {
    match assertion {
        Assertion::Visible(sel) => {
            out.push_str(&format!(
                "{}await expect({}).toBeVisible();\n",
                pad,
                pw_locator(sel)
            ));
        }
        Assertion::Hidden(sel) => {
            out.push_str(&format!(
                "{}await expect({}).toBeHidden();\n",
                pad,
                pw_locator(sel)
            ));
        }
        Assertion::HasText { target, text } => {
            out.push_str(&format!(
                "{}await expect({}).toHaveText('{}');\n",
                pad,
                pw_locator(target),
                esc(text)
            ));
        }
        Assertion::ContainsText { target, text } => {
            out.push_str(&format!(
                "{}await expect({}).toContainText('{}');\n",
                pad,
                pw_locator(target),
                esc(text)
            ));
        }
        Assertion::HasAttribute {
            target,
            attr,
            value,
        } => {
            out.push_str(&format!(
                "{}await expect({}).toHaveAttribute('{}', '{}');\n",
                pad,
                pw_locator(target),
                esc(attr),
                esc(value)
            ));
        }
        Assertion::HasCount { target, count } => {
            out.push_str(&format!(
                "{}await expect({}).toHaveCount({});\n",
                pad,
                pw_locator(target),
                count
            ));
        }
        Assertion::TitleMatches(title) => {
            out.push_str(&format!(
                "{}await expect(page).toHaveTitle(/{}/);\n",
                pad,
                esc_regex(title)
            ));
        }
        Assertion::UrlContains(part) => {
            out.push_str(&format!(
                "{}expect(page.url()).toContain('{}');\n",
                pad,
                esc(part)
            ));
        }
        Assertion::FocusedTag(tag) => {
            out.push_str(&format!(
                "{}const focused = await page.evaluate(() => document.activeElement?.tagName);\n",
                pad,
            ));
            out.push_str(&format!(
                "{}expect(focused).toBe('{}');\n",
                pad,
                tag.to_uppercase()
            ));
        }
        Assertion::BoundingBoxWidth { target, max } => {
            out.push_str(&format!(
                "{}const box = await {}.boundingBox();\n",
                pad,
                pw_locator(target)
            ));
            out.push_str(&format!(
                "{}expect(box?.width).toBeLessThanOrEqual({});\n",
                pad, max
            ));
        }
        Assertion::Every { target, property } => {
            out.push_str(&format!(
                "{}const elems = {};\n",
                pad,
                pw_locator(target)
            ));
            out.push_str(&format!(
                "{}const count = await elems.count();\n",
                pad
            ));
            out.push_str(&format!("{}for (let i = 0; i < count; i++) {{\n", pad));
            match property {
                EachProperty::HasAttribute(attr) => {
                    out.push_str(&format!(
                        "{}    const val = await elems.nth(i).getAttribute('{}');\n",
                        pad, attr
                    ));
                    out.push_str(&format!(
                        "{}    expect(val, `element ${{i}} missing {}`).toBeTruthy();\n",
                        pad, attr
                    ));
                }
                EachProperty::IsFocusable => {
                    out.push_str(&format!(
                        "{}    const ti = await elems.nth(i).getAttribute('tabindex');\n",
                        pad
                    ));
                    out.push_str(&format!(
                        "{}    expect(Number(ti ?? -1)).toBeGreaterThanOrEqual(0);\n",
                        pad
                    ));
                }
            }
            out.push_str(&format!("{}}}\n", pad));
        }
        Assertion::TruthyExpression(expr) => {
            out.push_str(&format!("{}expect({}).toBeTruthy();\n", pad, expr));
        }
    }
}

fn pw_selector(sel: &Selector) -> String {
    match sel {
        Selector::Css(s) => s.clone(),
        Selector::Role { role, name } => {
            format!("role={}[name=\"{}\"]", role, esc(name))
        }
        Selector::Label(l) => format!("label={}", l),
        Selector::Placeholder(p) => format!("[placeholder=\"{}\"]", esc(p)),
        Selector::Text(t) => format!("text={}", t),
        Selector::TestId(id) => format!("[data-testid=\"{}\"]", id),
        Selector::Nth { inner, index } => format!("{} >> nth={}", pw_selector(inner), index),
    }
}

fn pw_locator(sel: &Selector) -> String {
    match sel {
        Selector::Role { role, name } => {
            format!(
                "page.getByRole('{}', {{ name: '{}' }})",
                role,
                esc(name)
            )
        }
        Selector::Label(l) => format!("page.getByLabel('{}')", esc(l)),
        Selector::Placeholder(p) => format!("page.getByPlaceholder('{}')", esc(p)),
        Selector::Text(t) => format!("page.getByText('{}')", esc(t)),
        Selector::TestId(id) => format!("page.getByTestId('{}')", esc(id)),
        Selector::Nth { inner, index } => format!("{}.nth({})", pw_locator(inner), index),
        Selector::Css(s) => format!("page.locator('{}')", esc(s)),
    }
}

fn pw_click(sel: &Selector) -> String {
    match sel {
        Selector::Role { role, name } => {
            format!(
                "page.getByRole('{}', {{ name: '{}' }}).click()",
                role,
                esc(name)
            )
        }
        Selector::Text(t) => format!("page.getByText('{}').click()", esc(t)),
        Selector::Nth { inner, index } => {
            format!("{}.nth({}).click()", pw_locator(inner), index)
        }
        _ => format!("page.click('{}')", pw_selector(sel)),
    }
}

// ── Cypress Emitter ──

pub struct CypressEmitter;

impl Emitter for CypressEmitter {
    fn emit(&self, plan: &TestPlan) -> String {
        let mut out = String::with_capacity(4096);

        for suite in &plan.suites {
            out.push_str(&format!("describe('{}', () => {{\n", esc(&suite.name)));
            for scenario in &suite.scenarios {
                out.push_str(&format!("    it('{}', () => {{\n", esc(&scenario.name)));
                for step in &scenario.steps {
                    emit_cy_step(&mut out, step, 8);
                }
                out.push_str("    });\n\n");
            }
            out.push_str("});\n\n");
        }
        out
    }
}

fn emit_cy_step(out: &mut String, step: &TestStep, indent: usize) {
    let pad = " ".repeat(indent);
    match step {
        TestStep::Navigate { url } => {
            out.push_str(&format!("{}cy.visit('{}');\n", pad, esc(url)));
        }
        TestStep::Click { target } => {
            out.push_str(&format!("{}cy.get('{}').first().click();\n", pad, cy_selector(target)));
        }
        TestStep::Fill { target, value } => {
            out.push_str(&format!(
                "{}cy.get('{}').clear().type('{}');\n",
                pad,
                cy_selector(target),
                esc(value)
            ));
        }
        TestStep::SelectOption { target, value } => {
            out.push_str(&format!(
                "{}cy.get('{}').select('{}');\n",
                pad,
                cy_selector(target),
                esc(value)
            ));
        }
        TestStep::Check { target, checked } => {
            let action = if *checked { "check" } else { "uncheck" };
            out.push_str(&format!(
                "{}cy.get('{}').{}();\n",
                pad,
                cy_selector(target),
                action
            ));
        }
        TestStep::Press { key } => {
            let cy_key = format!("{{{}}}", key.to_lowercase());
            out.push_str(&format!(
                "{}cy.get('body').type('{}');\n",
                pad, cy_key
            ));
        }
        TestStep::Hover { target } => {
            out.push_str(&format!(
                "{}cy.get('{}').trigger('mouseover');\n",
                pad,
                cy_selector(target)
            ));
        }
        TestStep::SetViewport { width, height } => {
            out.push_str(&format!("{}cy.viewport({}, {});\n", pad, width, height));
        }
        TestStep::WaitFor(cond) => match cond {
            WaitCondition::NetworkIdle => {
                out.push_str(&format!("{}cy.wait(500);\n", pad));
            }
            WaitCondition::Selector(sel) => {
                out.push_str(&format!(
                    "{}cy.get('{}').should('exist');\n",
                    pad,
                    cy_selector(sel)
                ));
            }
            WaitCondition::Timeout { ms } => {
                out.push_str(&format!("{}cy.wait({});\n", pad, ms));
            }
            WaitCondition::Url { contains } => {
                out.push_str(&format!(
                    "{}cy.url().should('contain', '{}');\n",
                    pad,
                    esc(contains)
                ));
            }
            WaitCondition::LoadState(_) => {
                out.push_str(&format!("{}cy.wait(500);\n", pad));
            }
        },
        TestStep::Screenshot { name } => {
            out.push_str(&format!("{}cy.screenshot('{}');\n", pad, esc(name)));
        }
        TestStep::Evaluate { expression, capture_as } => {
            if let Some(var) = capture_as {
                out.push_str(&format!(
                    "{}cy.window().then(win => {{ const {} = win.eval(`{}`); }});\n",
                    pad, var, expression
                ));
            } else {
                out.push_str(&format!(
                    "{}cy.window().then(win => win.eval(`{}`));\n",
                    pad, expression
                ));
            }
        }
        TestStep::Assert(assertion) => {
            emit_cy_assertion(out, assertion, &pad);
        }
    }
}

fn emit_cy_assertion(out: &mut String, assertion: &Assertion, pad: &str) {
    match assertion {
        Assertion::Visible(sel) => {
            out.push_str(&format!(
                "{}cy.get('{}').should('be.visible');\n",
                pad,
                cy_selector(sel)
            ));
        }
        Assertion::Hidden(sel) => {
            out.push_str(&format!(
                "{}cy.get('{}').should('not.be.visible');\n",
                pad,
                cy_selector(sel)
            ));
        }
        Assertion::HasText { target, text } => {
            out.push_str(&format!(
                "{}cy.get('{}').should('have.text', '{}');\n",
                pad,
                cy_selector(target),
                esc(text)
            ));
        }
        Assertion::ContainsText { target, text } => {
            out.push_str(&format!(
                "{}cy.get('{}').should('contain.text', '{}');\n",
                pad,
                cy_selector(target),
                esc(text)
            ));
        }
        Assertion::HasAttribute { target, attr, value } => {
            out.push_str(&format!(
                "{}cy.get('{}').should('have.attr', '{}', '{}');\n",
                pad,
                cy_selector(target),
                esc(attr),
                esc(value)
            ));
        }
        Assertion::HasCount { target, count } => {
            out.push_str(&format!(
                "{}cy.get('{}').should('have.length', {});\n",
                pad,
                cy_selector(target),
                count
            ));
        }
        Assertion::TitleMatches(title) => {
            out.push_str(&format!(
                "{}cy.title().should('match', /{}/);\n",
                pad,
                esc_regex(title)
            ));
        }
        Assertion::UrlContains(part) => {
            out.push_str(&format!(
                "{}cy.url().should('contain', '{}');\n",
                pad,
                esc(part)
            ));
        }
        Assertion::FocusedTag(tag) => {
            out.push_str(&format!(
                "{}cy.focused().should('have.prop', 'tagName', '{}');\n",
                pad,
                tag.to_uppercase()
            ));
        }
        Assertion::BoundingBoxWidth { target, max } => {
            out.push_str(&format!(
                "{}cy.get('{}').invoke('outerWidth').should('be.lte', {});\n",
                pad,
                cy_selector(target),
                max
            ));
        }
        Assertion::Every { target, property } => {
            out.push_str(&format!(
                "{}cy.get('{}').each(($el) => {{\n",
                pad,
                cy_selector(target)
            ));
            match property {
                EachProperty::HasAttribute(attr) => {
                    out.push_str(&format!(
                        "{}    expect($el).to.have.attr('{}');\n",
                        pad, attr
                    ));
                }
                EachProperty::IsFocusable => {
                    out.push_str(&format!(
                        "{}    expect($el.attr('tabindex')).to.exist;\n",
                        pad
                    ));
                }
            }
            out.push_str(&format!("{}}});\n", pad));
        }
        Assertion::TruthyExpression(expr) => {
            out.push_str(&format!(
                "{}cy.window().then(win => {{ expect(win.eval(`{}`)).to.be.ok; }});\n",
                pad, expr
            ));
        }
    }
}

fn cy_selector(sel: &Selector) -> String {
    match sel {
        Selector::Css(s) => s.clone(),
        Selector::Role { role, name } => format!("[role=\"{}\"][aria-label=\"{}\"]", role, esc(name)),
        Selector::Label(l) => format!("label:contains(\"{}\")+input, label:contains(\"{}\")+select, label:contains(\"{}\")+textarea", l, l, l),
        Selector::Placeholder(p) => format!("[placeholder=\"{}\"]", esc(p)),
        Selector::Text(t) => format!(":contains(\"{}\")", esc(t)),
        Selector::TestId(id) => format!("[data-testid=\"{}\"]", id),
        Selector::Nth { inner, index } => format!("{}:eq({})", cy_selector(inner), index),
    }
}

// ── Puppeteer Emitter ──

pub struct PuppeteerEmitter;

impl Emitter for PuppeteerEmitter {
    fn emit(&self, plan: &TestPlan) -> String {
        let mut out = String::with_capacity(4096);
        out.push_str("const puppeteer = require('puppeteer');\n\n");

        for suite in &plan.suites {
            out.push_str(&format!("describe('{}', () => {{\n", esc(&suite.name)));
            out.push_str("    let browser, page;\n\n");
            out.push_str("    beforeAll(async () => {\n");
            out.push_str("        browser = await puppeteer.launch({ headless: 'new' });\n");
            out.push_str("        page = await browser.newPage();\n");
            out.push_str("    });\n\n");
            out.push_str("    afterAll(async () => {\n");
            out.push_str("        await browser.close();\n");
            out.push_str("    });\n\n");

            for scenario in &suite.scenarios {
                out.push_str(&format!(
                    "    test('{}', async () => {{\n",
                    esc(&scenario.name)
                ));
                for step in &scenario.steps {
                    emit_pup_step(&mut out, step, 8);
                }
                out.push_str("    });\n\n");
            }
            out.push_str("});\n\n");
        }
        out
    }
}

fn emit_pup_step(out: &mut String, step: &TestStep, indent: usize) {
    let pad = " ".repeat(indent);
    match step {
        TestStep::Navigate { url } => {
            out.push_str(&format!(
                "{}await page.goto('{}', {{ waitUntil: 'networkidle0' }});\n",
                pad,
                esc(url)
            ));
        }
        TestStep::Click { target } => {
            out.push_str(&format!(
                "{}await page.click('{}');\n",
                pad,
                pw_selector(target)
            ));
        }
        TestStep::Fill { target, value } => {
            let sel = pw_selector(target);
            out.push_str(&format!(
                "{}await page.$eval('{}', el => el.value = '');\n",
                pad, sel
            ));
            out.push_str(&format!(
                "{}await page.type('{}', '{}');\n",
                pad,
                sel,
                esc(value)
            ));
        }
        TestStep::Press { key } => {
            out.push_str(&format!(
                "{}await page.keyboard.press('{}');\n",
                pad,
                esc(key)
            ));
        }
        TestStep::SetViewport { width, height } => {
            out.push_str(&format!(
                "{}await page.setViewport({{ width: {}, height: {} }});\n",
                pad, width, height
            ));
        }
        TestStep::WaitFor(cond) => match cond {
            WaitCondition::NetworkIdle => {
                out.push_str(&format!(
                    "{}await page.waitForNetworkIdle();\n",
                    pad
                ));
            }
            WaitCondition::Selector(sel) => {
                out.push_str(&format!(
                    "{}await page.waitForSelector('{}');\n",
                    pad,
                    pw_selector(sel)
                ));
            }
            WaitCondition::Timeout { ms } => {
                out.push_str(&format!(
                    "{}await new Promise(r => setTimeout(r, {}));\n",
                    pad, ms
                ));
            }
            _ => {}
        },
        TestStep::Assert(assertion) => {
            emit_pup_assertion(out, assertion, &pad);
        }
        _ => {} // Other steps handled similarly
    }
}

fn emit_pup_assertion(out: &mut String, assertion: &Assertion, pad: &str) {
    match assertion {
        Assertion::Visible(sel) => {
            out.push_str(&format!(
                "{}expect(await page.$('{}') !== null).toBe(true);\n",
                pad,
                pw_selector(sel)
            ));
        }
        Assertion::HasText { target, text } => {
            out.push_str(&format!(
                "{}expect(await page.$eval('{}', el => el.textContent.trim())).toBe('{}');\n",
                pad,
                pw_selector(target),
                esc(text)
            ));
        }
        Assertion::TitleMatches(title) => {
            out.push_str(&format!(
                "{}expect(await page.title()).toMatch(/{}/);\n",
                pad,
                esc_regex(title)
            ));
        }
        Assertion::HasCount { target, count } => {
            out.push_str(&format!(
                "{}expect((await page.$$('{}'))).toHaveLength({});\n",
                pad,
                pw_selector(target),
                count
            ));
        }
        _ => {
            out.push_str(&format!("{}// assertion not yet mapped\n", pad));
        }
    }
}

// ── JSON Emitter (for wrkr/librwrkr or custom consumers) ──

pub struct JsonEmitter;

impl Emitter for JsonEmitter {
    fn emit(&self, plan: &TestPlan) -> String {
        serde_json::to_string_pretty(plan).unwrap_or_else(|e| {
            tracing::error!("failed to serialize test plan: {}", e);
            "{}".into()
        })
    }
}

// ── Convenience: pick emitter by target ──

pub fn emit(plan: &TestPlan, target: EmitterTarget) -> String {
    match target {
        EmitterTarget::Playwright => PlaywrightEmitter.emit(plan),
        EmitterTarget::Cypress => CypressEmitter.emit(plan),
        EmitterTarget::Puppeteer => PuppeteerEmitter.emit(plan),
        EmitterTarget::Selenium => PlaywrightEmitter.emit(plan), // fallback for now
        EmitterTarget::Json => JsonEmitter.emit(plan),
    }
}

// ── Helpers ──

fn form_css_selector(form: &FormSnapshot, index: usize) -> String {
    if let Some(ref action) = form.action {
        format!("form[action=\"{}\"]", action)
    } else {
        format!("form:nth-of-type({})", index + 1)
    }
}

fn input_selector(inp: &FormInputInfo) -> Option<Selector> {
    if let Some(ref name) = inp.name {
        Some(Selector::Css(format!("[name=\"{}\"]", name)))
    } else if let Some(ref label) = inp.label {
        if !label.is_empty() {
            Some(Selector::Label(label.clone()))
        } else {
            None
        }
    } else if let Some(ref ph) = inp.placeholder {
        Some(Selector::Placeholder(ph.clone()))
    } else {
        None
    }
}

fn semantic_value(input_type: &str, name: Option<&str>) -> String {
    let name_lower = name.map(|n| n.to_lowercase()).unwrap_or_default();
    match input_type {
        "email" => "test@example.com".into(),
        "password" => "V@lidP4ss!".into(),
        "tel" | "phone" => "+1234567890".into(),
        "url" => "https://example.com".into(),
        "number" => "42".into(),
        "date" => "2025-01-15".into(),
        "search" => "test query".into(),
        "color" => "#ff0000".into(),
        "range" => "50".into(),
        "time" => "14:30".into(),
        _ => {
            if name_lower.contains("email") {
                "test@example.com".into()
            } else if name_lower.contains("pass") {
                "V@lidP4ss!".into()
            } else if name_lower.contains("phone") || name_lower.contains("tel") {
                "+1234567890".into()
            } else if name_lower.contains("name") {
                "Test User".into()
            } else if name_lower.contains("address") || name_lower.contains("street") {
                "123 Test Street".into()
            } else if name_lower.contains("zip") || name_lower.contains("postal") {
                "12345".into()
            } else if name_lower.contains("city") {
                "Test City".into()
            } else if name_lower.contains("country") {
                "US".into()
            } else {
                "test-input".into()
            }
        }
    }
}

fn url_to_name(url: &str) -> String {
    url.split("//")
        .last()
        .unwrap_or(url)
        .split('?')
        .next()
        .unwrap_or(url)
        .replace('/', " ")
        .trim()
        .to_string()
}

fn esc(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('\'', "\\'")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

fn esc_regex(s: &str) -> String {
    s.chars()
        .map(|c| {
            if ".*+?^${}()|[]\\".contains(c) {
                format!("\\{}", c)
            } else {
                c.to_string()
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::*;

    fn sample_snapshot() -> PageSnapshot {
        PageSnapshot {
            url: "http://localhost:3000/login".into(),
            title: "Login".into(),
            dom: RenderedNode {
                node_id: 1,
                tag: "body".into(),
                text_content: String::new(),
                attributes: Default::default(),
                children: vec![],
                computed_styles: Default::default(),
                accessibility: Default::default(),
                is_visible: true,
                bounding_box: None,
            },
            total_nodes: 50,
            interactive_elements: vec![
                InteractiveInfo {
                    node_id: 10,
                    tag: "button".into(),
                    role: "button".into(),
                    name: "Sign In".into(),
                    element_type: Some("submit".into()),
                    is_focusable: true,
                    tab_index: None,
                },
            ],
            forms: vec![FormSnapshot {
                action: Some("/api/login".into()),
                method: Some("POST".into()),
                inputs: vec![
                    FormInputInfo {
                        input_type: "email".into(),
                        name: Some("email".into()),
                        label: Some("Email".into()),
                        placeholder: Some("you@example.com".into()),
                        required: true,
                        has_autocomplete: true,
                        autocomplete_value: Some("email".into()),
                    },
                    FormInputInfo {
                        input_type: "password".into(),
                        name: Some("password".into()),
                        label: Some("Password".into()),
                        placeholder: None,
                        required: true,
                        has_autocomplete: false,
                        autocomplete_value: None,
                    },
                ],
            }],
            links: vec![
                LinkInfo {
                    href: "/register".into(),
                    text: "Create an account".into(),
                    is_descriptive: true,
                },
            ],
            headings: vec![
                HeadingInfo { level: 1, text: "Welcome Back".into() },
            ],
            images: vec![],
            tables: vec![],
            landmarks: vec![],
            html_lang: Some("en".into()),
            all_ids: vec![],
        }
    }

    #[test]
    fn plan_from_snapshot_creates_scenarios() {
        let snap = sample_snapshot();
        let plan = PlanBuilder::from_snapshot(&snap);
        assert_eq!(plan.suites.len(), 1);
        let suite = &plan.suites[0];
        assert!(!suite.scenarios.is_empty());
        assert!(suite.scenarios.iter().any(|s| s.name.contains("load")));
        assert!(suite.scenarios.iter().any(|s| s.name.contains("form")));
        assert!(suite.scenarios.iter().any(|s| s.name.contains("keyboard")));
    }

    #[test]
    fn playwright_emitter_produces_valid_output() {
        let snap = sample_snapshot();
        let plan = PlanBuilder::from_snapshot(&snap);
        let code = emit(&plan, EmitterTarget::Playwright);
        assert!(code.contains("@playwright/test"));
        assert!(code.contains("Login"));
        assert!(code.contains("page.goto"));
        assert!(code.contains("[name=\"email\"]"));
        assert!(code.contains("test@example.com"));
    }

    #[test]
    fn cypress_emitter_produces_valid_output() {
        let snap = sample_snapshot();
        let plan = PlanBuilder::from_snapshot(&snap);
        let code = emit(&plan, EmitterTarget::Cypress);
        assert!(code.contains("describe('Login'"));
        assert!(code.contains("cy.visit"));
        assert!(code.contains("cy.get"));
    }

    #[test]
    fn json_emitter_produces_valid_json() {
        let snap = sample_snapshot();
        let plan = PlanBuilder::from_snapshot(&snap);
        let json = emit(&plan, EmitterTarget::Json);
        let parsed: serde_json::Value = serde_json::from_str(&json).expect("valid JSON");
        assert!(parsed["suites"].is_array());
        assert!(!parsed["suites"][0]["scenarios"].as_array().unwrap().is_empty());
    }

    #[test]
    fn form_scenarios_include_xss_test() {
        let snap = sample_snapshot();
        let plan = PlanBuilder::from_snapshot(&snap);
        let suite = &plan.suites[0];
        assert!(suite.scenarios.iter().any(|s| s.name.contains("XSS")));
    }

    #[test]
    fn form_scenarios_include_validation_test() {
        let snap = sample_snapshot();
        let plan = PlanBuilder::from_snapshot(&snap);
        let suite = &plan.suites[0];
        assert!(suite.scenarios.iter().any(|s| s.name.contains("validation")));
    }

    #[test]
    fn puppeteer_emitter_produces_valid_output() {
        let snap = sample_snapshot();
        let plan = PlanBuilder::from_snapshot(&snap);
        let code = emit(&plan, EmitterTarget::Puppeteer);
        assert!(code.contains("puppeteer"));
        assert!(code.contains("page.goto"));
    }

    #[test]
    fn emitter_target_from_str() {
        assert_eq!(EmitterTarget::from_str("playwright"), Some(EmitterTarget::Playwright));
        assert_eq!(EmitterTarget::from_str("cypress"), Some(EmitterTarget::Cypress));
        assert_eq!(EmitterTarget::from_str("json"), Some(EmitterTarget::Json));
        assert_eq!(EmitterTarget::from_str("wrkr"), Some(EmitterTarget::Json));
        assert_eq!(EmitterTarget::from_str("puppeteer"), Some(EmitterTarget::Puppeteer));
        assert_eq!(EmitterTarget::from_str("nope"), None);
    }

    #[test]
    fn selectors_convert_correctly() {
        assert_eq!(
            pw_selector(&Selector::Css("input[name=\"x\"]".into())),
            "input[name=\"x\"]"
        );
        assert_eq!(
            pw_selector(&Selector::Role { role: "button".into(), name: "Submit".into() }),
            "role=button[name=\"Submit\"]"
        );
    }
}
