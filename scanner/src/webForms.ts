import type { Page } from "playwright";
import { registrableDomain } from "./crawl.ts";
import type { FormFieldInfo, FormFieldKind, FormIssue, FormSummary } from "./types.ts";

/*
 * Web form analysis. axe finds controls with no name at all; it does not find the problems that make a
 * long form hard to use: unlabeled radio groups, placeholder-only labels, required fields marked only
 * by a red asterisk, errors not tied to their fields, missing autocomplete, CAPTCHAs, embedded form tools.
 *
 * Three layers: a browser script that returns plain facts (RawForm), a pure function that turns the
 * facts into issues (formIssues), and a builder that makes FormSummary records (buildForms).
 * Error handling is only checked from what is on the page at scan time: a form whose error messages
 * appear after a failed submit can only be fully tested by hand.
 */

export const MAX_FORMS_PER_PAGE = 12;
export const MAX_FIELDS_SHOWN = 60;
const MAX_RAW_FIELDS = 200;
const MAX_ISSUE_FIELDS = 8;

/* ---------- Known form, survey, booking and payment tools ---------- */

interface FormTool {
  re: RegExp;
  name: string;
  /** Only when the path matches too (Google hosts forms and much else on docs.google.com). */
  path?: RegExp;
  payment?: boolean;
}

const FORM_TOOLS: FormTool[] = [
  { re: /(^|\.)typeform\.com$/, name: "Typeform" },
  { re: /(^|\.)(jotform\.com|jotform\.me|jotform\.us)$/, name: "JotForm" },
  { re: /^docs\.google\.com$/, name: "Google Forms", path: /^\/forms\b/ },
  { re: /^forms\.gle$/, name: "Google Forms" },
  { re: /(^|\.)(formstack\.com|formstacksites\.com)$/, name: "Formstack" },
  { re: /(^|\.)smartsheet\.com$/, name: "Smartsheet" },
  { re: /(^|\.)wufoo\.com$/, name: "Wufoo" },
  { re: /(^|\.)cognitoforms\.com$/, name: "Cognito Forms" },
  { re: /(^|\.)(hsforms\.com|hsforms\.net|forms\.hubspot\.com)$/, name: "HubSpot Forms" },
  { re: /(^|\.)airtable\.com$/, name: "Airtable" },
  { re: /^forms\.(office|microsoft)\.com$/, name: "Microsoft Forms" },
  { re: /(^|\.)surveymonkey\.com$/, name: "SurveyMonkey" },
  { re: /(^|\.)qualtrics\.com$/, name: "Qualtrics" },
  { re: /(^|\.)(formassembly\.com|tfaforms\.com|tfaforms\.net)$/, name: "FormAssembly" },
  { re: /(^|\.)(123formbuilder\.com|formsite\.com|zohoforms\.com|forms\.zoho\.com)$/, name: "Form builder" },
  { re: /(^|\.)paymentus\.com$/, name: "Paymentus", payment: true },
  { re: /(^|\.)invoicecloud\.net$|(^|\.)invoicecloud\.com$/, name: "InvoiceCloud", payment: true },
  { re: /(^|\.)municipay\.com$/, name: "MuniPay", payment: true },
  { re: /(^|\.)(govpaynet\.com|govpay\.net)$/, name: "GovPay", payment: true },
  { re: /(^|\.)(authorize\.net|authorizenet\.com)$/, name: "Authorize.Net", payment: true },
  { re: /(^|\.)stripe\.com$/, name: "Stripe", payment: true },
  { re: /(^|\.)(paypal\.com|paypalobjects\.com)$/, name: "PayPal", payment: true },
  { re: /(^|\.)(officialpayments\.com|xpress-pay\.com|xpressbillpay\.com|payit\.com|point-and-pay\.com|pointandpay\.net)$/, name: "Payment portal", payment: true },
  { re: /(^|\.)calendly\.com$/, name: "Calendly" },
  { re: /(^|\.)(acuityscheduling\.com|as\.me)$/, name: "Acuity Scheduling" },
  { re: /(^|\.)(appfolio\.com|appfolio\.net)$/, name: "AppFolio" },
  { re: /(^|\.)buildium\.com$/, name: "Buildium" },
  { re: /(^|\.)(seeclickfix\.com|govqa\.us|govqa\.com|mycivic\.com|opengov\.com|viewpointcloud\.com|accela\.com)$/, name: "Government request portal" },
];

/** The form or payment tool an address belongs to, or null when it is not one we know. */
export function formToolProvider(src: string): { name: string; payment: boolean } | null {
  let u: URL;
  try {
    u = new URL(src);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  for (const t of FORM_TOOLS) {
    if (!t.re.test(host)) continue;
    if (t.path && !t.path.test(u.pathname)) continue;
    return { name: t.name, payment: !!t.payment };
  }
  return null;
}

/** Names from FORM_TOOLS that take payments, so the worklist can mark a form as used for payments. */
export function isPaymentTool(name: string | null | undefined): boolean {
  return !!name && FORM_TOOLS.some((t) => t.payment && t.name === name);
}

/* ---------- Raw facts from the browser ---------- */

export interface RawField {
  /** name attribute, else id. */
  name: string;
  tag: string;
  /** input type, lower case; "" for select and textarea. */
  type: string;
  kind: FormFieldKind;
  label: string | null;
  labelSource: NonNullable<FormFieldInfo["labelSource"]>;
  /** The label text with any asterisk still in it. */
  labelRaw: string;
  placeholder: string | null;
  /** required or aria-required="true". */
  required: boolean;
  autocomplete: string | null;
  tabindex: number | null;
  selector: string;
  /** Radio or checkbox group key (shared name, or the container of 3+ related checkboxes). */
  group?: string;
  /** The group sits in a fieldset with a legend, or a role=group/radiogroup with a name. */
  groupLabeled?: boolean;
  ariaInvalid: boolean;
  /** aria-describedby or aria-errormessage points at an element that has text. */
  errorLinked: boolean;
}

export interface RawError {
  text: string;
  selector: string;
  /** Some field's aria-describedby or aria-errormessage points at it. */
  referenced: boolean;
  /** An error summary: it links to the fields, which is fine without describedby. */
  isSummary: boolean;
}

export interface RawForm {
  /** "form" for a <form>; "group" for controls with a button that are not inside a <form>. */
  tag: "form" | "group";
  selector: string;
  /** The action attribute as written; null when there is none. */
  action: string | null;
  /** The action resolved against the page, for host checks. */
  actionResolved: string | null;
  name: string | null;
  fields: RawField[];
  fieldsTotal: number;
  hasSubmit: boolean;
  multiStep: boolean;
  errors: RawError[];
  /** What kind of CAPTCHA was found, or null. */
  captcha: string | null;
  /** Names of anything inside the form with tabindex above 0. */
  positiveTabindex: string[];
}

export interface RawIframe {
  src: string;
  title: string | null;
  selector: string;
  name: string | null;
}

export interface RawForms {
  forms: RawForm[];
  iframes: RawIframe[];
}

/*
 * The script that runs in the page. It is a plain string (not a TypeScript function) so the TS loader
 * cannot add helpers to it, and so it can use named inner functions. It only reads; it returns data.
 */
const SCRIPT = String.raw`(function (limits) {
  var BUTTONS = "button, input[type=submit], input[type=button], input[type=image], [role=button]";
  var SKIP = /^(hidden|submit|button|reset|image)$/;
  var CONTROLS = "input, select, textarea";
  var ERROR_SEL = "[role=alert], [aria-live], .error, .errors, .error-message, .field-error, .invalid-feedback, .form-error";
  var ERRORISH = /error|invalid|required|must |please|problem|incorrect|not valid/i;
  var CAPTCHA_SEL = ".g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], [class*='captcha' i], [id*='captcha' i], iframe[src*='recaptcha' i], iframe[src*='hcaptcha' i], iframe[src*='turnstile' i], iframe[src*='captcha' i], img[src*='captcha' i], img[alt*='captcha' i]";

  function txt(s) { return (s || "").replace(/\s+/g, " ").trim(); }
  function esc(s) { return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, "\\$&"); }
  function unique(id) { return document.querySelectorAll("#" + esc(id)).length === 1; }
  function selectorOf(el) {
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && parts.length < 7) {
      if (cur.id && unique(cur.id)) { parts.unshift("#" + esc(cur.id)); return parts.join(" > "); }
      var idx = 1, sib = cur;
      while ((sib = sib.previousElementSibling)) { if (sib.tagName === cur.tagName) idx++; }
      parts.unshift(cur.tagName.toLowerCase() + ":nth-of-type(" + idx + ")");
      cur = cur.parentElement;
    }
    return (cur === document.body ? "body > " : "") + parts.join(" > ");
  }
  function visible(el) { return el.getClientRects().length > 0; }
  function idsOf(el, attr) {
    var out = [], ids = (el.getAttribute(attr) || "").split(/\s+/);
    for (var i = 0; i < ids.length; i++) { var t = ids[i] && document.getElementById(ids[i]); if (t) out.push(t); }
    return out;
  }
  function isControl(el) {
    if (el.tagName === "INPUT") return !SKIP.test((el.getAttribute("type") || "text").toLowerCase());
    return true;
  }
  function labelOf(el) {
    var by = idsOf(el, "aria-labelledby"), parts = [];
    for (var i = 0; i < by.length; i++) parts.push(by[i].textContent);
    var lb = txt(parts.join(" "));
    if (lb) return { text: lb, raw: lb, source: "aria-labelledby" };
    var al = txt(el.getAttribute("aria-label"));
    if (al) return { text: al, raw: al, source: "aria-label" };
    var raw = "", labels = el.labels;
    if (labels) {
      for (var j = 0; j < labels.length; j++) {
        var c = labels[j].cloneNode(true), inner = c.querySelectorAll("input, select, textarea");
        for (var k = 0; k < inner.length; k++) inner[k].remove();
        raw += " " + c.textContent;
      }
    }
    raw = txt(raw);
    if (raw.replace(/\*/g, "").trim()) return { text: txt(raw.replace(/\s*\*+\s*$/, "")), raw: raw, source: "label" };
    var ti = txt(el.getAttribute("title"));
    if (ti) return { text: ti, raw: raw, source: "title" };
    var ph = txt(el.getAttribute("placeholder"));
    if (ph) return { text: ph, raw: raw, source: "placeholder" };
    return { text: null, raw: raw, source: "none" };
  }
  function kindOf(el, type) {
    if (el.tagName === "SELECT") return (el.multiple || el.size > 1) ? "list" : "dropdown";
    if (el.tagName === "TEXTAREA") return "text";
    if (type === "checkbox" || type === "radio" || type === "file") return type;
    return "text";
  }
  function groupLabeled(el) {
    var fs = el.closest("fieldset");
    if (fs) { var lg = fs.querySelector(":scope > legend"); if (lg && txt(lg.textContent)) return true; }
    var g = el.closest("[role=group], [role=radiogroup]");
    if (g && (txt(g.getAttribute("aria-label")) || idsOf(g, "aria-labelledby").length)) return true;
    return false;
  }
  function headingNear(root) {
    var inner = root.querySelector("h1, h2, h3, h4, h5, h6");
    if (inner && txt(inner.textContent)) return txt(inner.textContent);
    var hs = document.querySelectorAll("h1, h2, h3, h4, h5, h6"), found = null;
    for (var i = 0; i < hs.length; i++) {
      if (hs[i].compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING && !root.contains(hs[i])) found = hs[i];
    }
    return found ? txt(found.textContent) : null;
  }
  function nameOf(root) {
    var al = txt(root.getAttribute("aria-label"));
    if (al) return al;
    var by = idsOf(root, "aria-labelledby"), parts = [];
    for (var i = 0; i < by.length; i++) parts.push(by[i].textContent);
    if (txt(parts.join(" "))) return txt(parts.join(" "));
    var h = headingNear(root);
    if (h) return h;
    var lgs = root.querySelectorAll("legend");
    if (lgs.length === 1 && txt(lgs[0].textContent)) return txt(lgs[0].textContent);
    return null;
  }
  function describe(root, controls) {
    var fields = [], radios = {}, boxes = {}, targets = [], tab = [];
    for (var i = 0; i < controls.length; i++) {
      var t = (controls[i].getAttribute("type") || "").toLowerCase();
      if (t === "radio" && controls[i].name) radios[controls[i].name] = (radios[controls[i].name] || 0) + 1;
      if (t === "checkbox" && controls[i].name) boxes[controls[i].name] = (boxes[controls[i].name] || 0) + 1;
    }
    var related = [];
    for (var n = 0; n < controls.length && fields.length < limits.maxFields; n++) {
      var el = controls[n];
      var type = el.tagName === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";
      var lab = labelOf(el);
      var ids = idsOf(el, "aria-describedby").concat(idsOf(el, "aria-errormessage"));
      var linked = false;
      for (var d = 0; d < ids.length; d++) { targets.push(ids[d]); if (txt(ids[d].textContent)) linked = true; }
      var f = {
        name: el.getAttribute("name") || el.id || "", tag: el.tagName.toLowerCase(), type: type, kind: kindOf(el, type),
        label: lab.text, labelSource: lab.source, labelRaw: lab.raw, placeholder: el.getAttribute("placeholder"),
        required: el.required === true || el.getAttribute("aria-required") === "true",
        autocomplete: el.getAttribute("autocomplete"),
        tabindex: el.hasAttribute("tabindex") ? parseInt(el.getAttribute("tabindex"), 10) : null,
        selector: selectorOf(el), ariaInvalid: el.getAttribute("aria-invalid") === "true", errorLinked: linked
      };
      if (type === "radio" && el.name && radios[el.name] > 1) { f.group = el.name; f.groupLabeled = groupLabeled(el); }
      if (type === "checkbox") {
        if (el.name && boxes[el.name] > 1) { f.group = el.name; f.groupLabeled = groupLabeled(el); }
        else {
          var anc = el.parentElement;
          while (anc && anc !== root && anc !== document.body) {
            if (anc.querySelectorAll("input[type=checkbox]").length >= 3 && anc.querySelectorAll("input[type=checkbox]").length <= 12) break;
            anc = anc.parentElement;
          }
          if (anc && anc !== root && anc !== document.body) {
            var at = related.indexOf(anc);
            if (at < 0) { related.push(anc); at = related.length - 1; }
            f.group = "checkboxes-" + (at + 1); f.groupLabeled = groupLabeled(el);
          }
        }
      }
      fields.push(f);
    }
    var tabs = root.querySelectorAll("[tabindex]");
    for (var q = 0; q < tabs.length; q++) {
      if (parseInt(tabs[q].getAttribute("tabindex"), 10) > 0) tab.push(tabs[q].getAttribute("name") || tabs[q].id || tabs[q].tagName.toLowerCase());
    }
    return { fields: fields, targets: targets, tab: tab };
  }
  function errorsOf(root, targets) {
    var out = [], cands = root.querySelectorAll(ERROR_SEL);
    for (var i = 0; i < cands.length && out.length < 20; i++) {
      var el = cands[i], text = txt(el.textContent);
      if (!text || !visible(el)) continue;
      if (el.parentElement && el.parentElement.closest(ERROR_SEL) && root.contains(el.parentElement.closest(ERROR_SEL))) continue;
      var role = el.getAttribute("role");
      if (role !== "alert" && el.hasAttribute("aria-live") && !ERRORISH.test(el.className + " " + el.id + " " + text)) continue;
      var ref = false;
      for (var t = 0; t < targets.length; t++) { if (targets[t] === el || el.contains(targets[t]) || targets[t].contains(el)) ref = true; }
      out.push({ text: text.slice(0, 120), selector: selectorOf(el), referenced: ref, isSummary: !!el.querySelector("a[href^='#']") });
    }
    return out;
  }
  function multiStepOf(root) {
    var btns = root.querySelectorAll(BUTTONS);
    for (var i = 0; i < btns.length; i++) {
      var t = txt(btns[i].getAttribute("value") || btns[i].textContent || btns[i].getAttribute("aria-label"));
      if (/^(next|previous|prev)\b/i.test(t)) return true;
    }
    if (/\bstep\s*\d+\s*(of|\/)\s*\d+\b/i.test(root.textContent || "")) return true;
    if (root.querySelector("[role=tablist], [role=progressbar], progress, .stepper, .wizard, .progressbar, .step-indicator, .steps")) return true;
    if (root.querySelectorAll("[data-step], .step, .form-step, .wizard-step, [role=tabpanel]").length >= 2) return true;
    var hidden = root.querySelectorAll("fieldset[hidden], fieldset[aria-hidden=true], section[hidden], section[aria-hidden=true], [role=tabpanel][hidden]");
    return hidden.length >= 1 && root.querySelectorAll("fieldset, section").length >= 2;
  }
  function hasSubmitIn(root) {
    if (root.querySelector(BUTTONS)) return true;
    if (root.id) { return !!document.querySelector("button[form='" + root.id + "'], input[type=submit][form='" + root.id + "']"); }
    return false;
  }
  function captchaOf(root) {
    var el = root.querySelector(CAPTCHA_SEL);
    if (!el) return null;
    var hint = (el.className || "") + " " + (el.getAttribute("src") || "") + " " + el.id;
    if (/recaptcha/i.test(hint)) return "reCAPTCHA";
    if (/hcaptcha|h-captcha/i.test(hint)) return "hCaptcha";
    if (/turnstile/i.test(hint)) return "Turnstile";
    if (el.tagName === "IMG") return "image CAPTCHA";
    return "CAPTCHA";
  }
  function raw(root, tag, controls) {
    var d = describe(root, controls);
    var act = root.tagName === "FORM" ? root.getAttribute("action") : null;
    var resolved = null;
    if (act) { try { resolved = new URL(act, location.href).href; } catch (e) { resolved = null; } }
    return {
      tag: tag, selector: selectorOf(root), action: act || null, actionResolved: resolved, name: nameOf(root),
      fields: d.fields, fieldsTotal: controls.length, hasSubmit: hasSubmitIn(root), multiStep: multiStepOf(root),
      errors: errorsOf(root, d.targets), captcha: captchaOf(root), positiveTabindex: d.tab
    };
  }

  var roots = [], forms = [];
  var formEls = document.querySelectorAll("form");
  for (var i = 0; i < formEls.length && forms.length < limits.maxForms; i++) {
    var ctl = [], all = formEls[i].querySelectorAll(CONTROLS);
    for (var c = 0; c < all.length; c++) { if (all[c].closest("form") === formEls[i] && isControl(all[c])) ctl.push(all[c]); }
    if (ctl.length === 0 && !formEls[i].querySelector(BUTTONS)) continue;
    roots.push(formEls[i]);
    forms.push(raw(formEls[i], "form", ctl));
  }
  var orphans = [], allc = document.querySelectorAll(CONTROLS);
  for (var o = 0; o < allc.length && orphans.length < 300; o++) { if (!allc[o].closest("form") && isControl(allc[o])) orphans.push(allc[o]); }
  var used = [];
  for (var p = 0; p < orphans.length && forms.length < limits.maxForms; p++) {
    if (used.indexOf(orphans[p]) >= 0) continue;
    var anc = orphans[p].parentElement, group = null;
    while (anc && anc !== document.body && anc !== document.documentElement) {
      var inside = [];
      for (var m = 0; m < orphans.length; m++) { if (anc.contains(orphans[m])) inside.push(orphans[m]); }
      if (inside.length >= 2 && anc.querySelector(BUTTONS)) { group = { root: anc, controls: inside }; break; }
      anc = anc.parentElement;
    }
    if (!group) continue;
    for (var u = 0; u < group.controls.length; u++) used.push(group.controls[u]);
    roots.push(group.root);
    forms.push(raw(group.root, "group", group.controls));
  }

  var iframes = [], frames = document.querySelectorAll("iframe");
  for (var k = 0; k < frames.length && iframes.length < 30; k++) {
    var fr = frames[k], src = fr.getAttribute("src") || "", inRoot = false;
    for (var r = 0; r < roots.length; r++) { if (roots[r].contains(fr)) inRoot = true; }
    if (inRoot || !src || /captcha|recaptcha|turnstile/i.test(src)) continue;
    var abs = "";
    try { abs = new URL(src, location.href).href; } catch (e2) { continue; }
    iframes.push({ src: abs, title: fr.getAttribute("title") || fr.getAttribute("aria-label") || null, selector: selectorOf(fr), name: headingNear(fr) });
  }
  return { forms: forms, iframes: iframes };
})`;

/** Read every form on the loaded page. Empty when the page cannot be read. */
export async function collectRawForms(page: Page): Promise<RawForms> {
  try {
    const limits = JSON.stringify({ maxForms: MAX_FORMS_PER_PAGE, maxFields: MAX_RAW_FIELDS });
    return (await page.evaluate(`${SCRIPT}(${limits})`)) as RawForms;
  } catch {
    return { forms: [], iframes: [] };
  }
}

/** Find the forms on the loaded page and judge them. */
export async function collectForms(page: Page, pageUrl: string, pageTitle = ""): Promise<FormSummary[]> {
  return buildForms(await collectRawForms(page), pageUrl, pageTitle);
}

/* ---------- Issues ---------- */

/** Issues that need a person: the scan can see they are there but not whether they are handled well. */
export const HAND_CHECK_CODES: ReadonlySet<string> = new Set(["captcha", "third-party-form", "multi-step", "file-upload"]);

const AC_TOKENS = new Set(
  ("name honorific-prefix given-name additional-name family-name honorific-suffix nickname username new-password current-password " +
    "one-time-code organization-title organization street-address address-line1 address-line2 address-line3 address-level4 address-level3 " +
    "address-level2 address-level1 country country-name postal-code cc-name cc-given-name cc-additional-name cc-family-name cc-number " +
    "cc-exp cc-exp-month cc-exp-year cc-csc cc-type transaction-currency transaction-amount language bday bday-day bday-month bday-year " +
    "sex url photo tel tel-country-code tel-national tel-area-code tel-local tel-extension email impp").split(" "),
);

/** True when the attribute holds a real autocomplete token ("off" and "on" say nothing about purpose). */
export function validAutocomplete(value: string | null | undefined): boolean {
  if (!value) return false;
  const tokens = value.toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.some((t) => AC_TOKENS.has(t));
}

const NOT_USER = /\b(property|project|site|job|location|business|work|contractor|employer|company|parcel|building|facility)\b/;

/** The autocomplete value a field about the user's own details should have, or null when it is not such a field. */
export function personalDataToken(f: Pick<RawField, "type" | "label" | "name" | "placeholder" | "kind">): string | null {
  if (f.kind !== "text" && f.kind !== "dropdown") return null;
  if (f.type === "email") return "email";
  if (f.type === "tel") return "tel";
  const text = (f.label || f.placeholder || f.name || "").toLowerCase().replace(/[_-]+/g, " ");
  if (!text || NOT_USER.test(text)) return null;
  if (/\be ?mail\b/.test(text)) return "email";
  if (/\b(phone|telephone|mobile|cell)\b/.test(text)) return "tel";
  if (/\b(first|given) name\b/.test(text)) return "given-name";
  if (/\b(last|family) name\b|\bsurname\b/.test(text)) return "family-name";
  if (/\b(full name|your name)\b|^(applicant |contact |owner )?name$/.test(text)) return "name";
  if (/\b(street|mailing|home|billing) address\b|^address( line \d)?$|\bstreet\b/.test(text)) return "street-address";
  if (/^city\b|\bcity\b|\btown\b/.test(text)) return "address-level2";
  if (/^state\b|\bprovince\b/.test(text)) return "address-level1";
  if (/\b(zip|postal)\b/.test(text)) return "postal-code";
  if (/\bcountry\b/.test(text)) return "country-name";
  if (/\b(birth ?date|date of birth|dob|birthday)\b/.test(text)) return "bday";
  if (/\b(card number|credit card|cc number)\b/.test(text)) return "cc-number";
  if (/\bname on card\b|\bcardholder\b/.test(text)) return "cc-name";
  if (/\bexpir/.test(text)) return "cc-exp";
  if (/\b(cvv|cvc|security code)\b/.test(text)) return "cc-csc";
  return null;
}

const LOOKS_REQUIRED = /\*|\brequired\b/i;

const WCAG: Record<string, string[]> = {
  "group-no-legend": ["1.3.1", "3.3.2"],
  "placeholder-only": ["3.3.2", "1.3.1"],
  "required-not-programmatic": ["3.3.2", "4.1.2"],
  "no-autocomplete": ["1.3.5"],
  "error-not-linked": ["3.3.1", "4.1.3"],
  "no-submit": ["2.1.1"],
  "positive-tabindex": ["2.4.3"],
  captcha: ["1.1.1", "3.3.8"],
  "third-party-form": ["4.1.2", "3.3.2"],
  "multi-step": ["3.3.1", "2.4.3"],
  "file-upload": ["2.1.1", "3.3.2"],
};

/** WCAG success criteria for an issue code. */
export function wcagForIssue(code: string): string[] {
  return WCAG[code] ?? [];
}

const names = (list: string[]) => [...new Set(list.filter(Boolean))].slice(0, MAX_ISSUE_FIELDS);
const fieldName = (f: RawField) => f.name || f.label || f.selector;
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function issue(code: string, text: string, count: number, fields: string[]): FormIssue {
  return { code, text, wcag: wcagForIssue(code), count, fields: names(fields) };
}

/**
 * Turn the facts about one form into issues. Pure. Fields with no name at all are left to axe
 * (label, select-name, button-name): this reports only what axe does not.
 */
export function formIssues(raw: RawForm): FormIssue[] {
  const out: FormIssue[] = [];
  const fields = raw.fields;

  const groups = new Map<string, RawField[]>();
  for (const f of fields) {
    if (f.group && (f.kind === "radio" || f.kind === "checkbox")) groups.set(f.group, [...(groups.get(f.group) ?? []), f]);
  }
  const unlabeled = [...groups].filter(([, m]) => m.length >= 2 && !m.some((f) => f.groupLabeled));
  if (unlabeled.length) {
    out.push(
      issue(
        "group-no-legend",
        `${plural(unlabeled.length, "group")} of radio buttons or checkboxes ${unlabeled.length === 1 ? "has" : "have"} no group label, so a screen reader reads the options without the question they answer.`,
        unlabeled.length,
        unlabeled.map(([g]) => g),
      ),
    );
  }

  const placeholder = fields.filter((f) => f.labelSource === "placeholder");
  if (placeholder.length) {
    out.push(
      issue(
        "placeholder-only",
        `${plural(placeholder.length, "field")} ${placeholder.length === 1 ? "has" : "have"} only placeholder text as a label. It disappears when someone types and is often too faint to read.`,
        placeholder.length,
        placeholder.map(fieldName),
      ),
    );
  }

  const looksRequired = fields.filter((f) => !f.required && f.labelSource !== "placeholder" && LOOKS_REQUIRED.test(f.labelRaw));
  if (looksRequired.length) {
    out.push(
      issue(
        "required-not-programmatic",
        `${plural(looksRequired.length, "field")} ${looksRequired.length === 1 ? "looks" : "look"} required (an asterisk or the word "required") but ${looksRequired.length === 1 ? "is" : "are"} not marked required in the code, so a screen reader does not say so.`,
        looksRequired.length,
        looksRequired.map(fieldName),
      ),
    );
  }

  const noAuto = fields.filter((f) => !validAutocomplete(f.autocomplete) && personalDataToken(f) !== null);
  if (noAuto.length) {
    out.push(
      issue(
        "no-autocomplete",
        `${plural(noAuto.length, "field")} ask${noAuto.length === 1 ? "s" : ""} for personal details but ${noAuto.length === 1 ? "has" : "have"} no autocomplete attribute, so browsers and assistive tools cannot fill ${noAuto.length === 1 ? "it" : "them"} in.`,
        noAuto.length,
        noAuto.map(fieldName),
      ),
    );
  }

  // Only what is on the page at scan time can be judged. Messages that appear after a failed submit
  // can only be fully tested by hand, so an empty form with no error text yields no issue.
  const unlinkedErrors = raw.errors.filter((e) => !e.referenced && !e.isSummary);
  const invalidUnlinked = fields.filter((f) => f.ariaInvalid && !f.errorLinked);
  if (unlinkedErrors.length || invalidUnlinked.length) {
    const n = unlinkedErrors.length + invalidUnlinked.length;
    out.push(
      issue(
        "error-not-linked",
        `${plural(n, "error message")} ${n === 1 ? "is" : "are"} shown but not tied to ${n === 1 ? "its field" : "their fields"} with aria-describedby, so a screen reader user does not hear what went wrong.`,
        n,
        [...invalidUnlinked.map(fieldName), ...unlinkedErrors.map((e) => `message: ${e.text.slice(0, 50)}`)],
      ),
    );
  }

  // One text field submits with Enter; two or more need a button. Controls that look like buttons count
  // because a keyboard user can operate them. A group of controls with no button is never reported
  // (it is only found when it has one).
  const typed = fields.filter((f) => f.kind !== "file" && f.kind !== "checkbox" && f.kind !== "radio");
  if (raw.tag === "form" && fields.length > 0 && !raw.hasSubmit && !raw.multiStep && !(fields.length === 1 && typed.length === 1)) {
    out.push(issue("no-submit", "The form has no submit button, so keyboard users cannot send it.", 1, []));
  }

  const tab = [...fields.filter((f) => (f.tabindex ?? 0) > 0).map(fieldName), ...raw.positiveTabindex];
  if (tab.length) {
    const unique = names(tab);
    out.push(
      issue(
        "positive-tabindex",
        `${plural(unique.length, "control")} ${unique.length === 1 ? "uses" : "use"} a tabindex above 0, which forces a tab order that differs from the reading order.`,
        unique.length,
        unique,
      ),
    );
  }

  if (raw.captcha) {
    out.push(
      issue(
        "captcha",
        `The form uses a ${raw.captcha}. People who are blind, have low vision or a cognitive disability need an accessible alternative; test it by hand.`,
        1,
        [raw.captcha],
      ),
    );
  }

  if (raw.multiStep) {
    out.push(
      issue(
        "multi-step",
        "The form has several steps. Check by hand that errors, progress and keyboard focus are handled when moving between steps. This is not a failure.",
        1,
        [],
      ),
    );
  }

  const files = fields.filter((f) => f.kind === "file");
  if (files.length) {
    out.push(
      issue(
        "file-upload",
        `The form has ${plural(files.length, "file upload")}. Check by hand that it works with a keyboard and that any drag-and-drop area has a button alternative.`,
        files.length,
        files.map(fieldName),
      ),
    );
  }
  return out;
}

/* ---------- Building summaries ---------- */

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function toInfo(f: RawField): FormFieldInfo {
  const info: FormFieldInfo = {
    name: f.name || f.label || f.selector,
    kind: f.kind,
    label: f.label,
    labelSource: f.labelSource,
    required: f.required,
    selector: f.selector,
  };
  if (f.group) info.group = f.group;
  return info;
}

/** Make summaries from what the browser saw. Pure. */
export function buildForms(raw: RawForms, pageUrl: string, pageTitle = ""): FormSummary[] {
  const out: FormSummary[] = [];
  const pageHost = hostOf(pageUrl) ?? "";
  for (const r of raw.forms ?? []) {
    const actionHost = hostOf(r.actionResolved);
    let thirdPartyHost: string | null = null;
    if (r.actionResolved && actionHost) {
      const known = formToolProvider(r.actionResolved);
      if (known) thirdPartyHost = known.name;
      else if (pageHost && registrableDomain(actionHost) !== registrableDomain(pageHost)) thirdPartyHost = actionHost;
    }
    const form: FormSummary = {
      kind: "web",
      page: pageUrl,
      selector: r.selector,
      action: r.action,
      thirdPartyHost,
      name: r.name || (pageTitle || null),
      fieldCount: r.fieldsTotal,
      fields: r.fields.slice(0, MAX_FIELDS_SHOWN).map(toInfo),
      multiStep: r.multiStep,
      issues: formIssues(r),
    };
    if (r.fieldsTotal > MAX_FIELDS_SHOWN) form.fieldsTruncated = true;
    out.push(form);
  }
  for (const f of raw.iframes ?? []) {
    if (out.length >= MAX_FORMS_PER_PAGE + 8) break;
    const tool = formToolProvider(f.src);
    if (!tool) continue;
    out.push({
      kind: "web",
      page: pageUrl,
      selector: f.selector,
      action: f.src,
      thirdPartyHost: tool.name,
      name: f.title || f.name || tool.name,
      fieldCount: 0,
      fields: [],
      multiStep: false,
      issues: [
        issue(
          "third-party-form",
          `This form is embedded from ${tool.name}. Its fields are inside another site's frame, so the scan cannot see labels, errors or keyboard use. Ask the vendor for their accessibility conformance report (VPAT) and test it by hand.`,
          1,
          [tool.name],
        ),
      ],
    });
  }
  return out;
}

/* ---------- Same form on several pages ---------- */

function actionKey(action: string | null | undefined, page: string | undefined): string {
  if (!action) return "";
  try {
    const u = new URL(action, page);
    const own = page ? new URL(page).host : "";
    return (u.host === own ? "" : u.host) + u.pathname;
  } catch {
    return action;
  }
}

/**
 * What makes two forms the same form: where they submit and which fields they have (names with digits
 * dropped, so "field_12" and "field_13" match). Labels are left out so fixing a label keeps the item.
 */
export function formSignature(f: Pick<FormSummary, "action" | "page" | "fields" | "selector" | "thirdPartyHost" | "fieldCount">): string {
  const act = actionKey(f.action, f.page);
  if (f.fieldCount === 0) return `embed|${f.thirdPartyHost ?? ""}|${act}`;
  const fieldNames = [...new Set(f.fields.map((x) => x.name.toLowerCase().replace(/\d+/g, "")).filter(Boolean))].sort();
  if (!act && fieldNames.length === 0) return `selector|${f.selector ?? ""}`;
  return `${act}|${fieldNames.join(",")}`;
}
