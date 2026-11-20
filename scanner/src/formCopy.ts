import type { Impact } from "./types.ts";

/*
 * Plain-language copy for web form items, per issue code. Severity is our call, since axe has none for
 * these. Items for codes in HAND_CHECK_CODES (webForms.ts) are reminders: the scan cannot prove them.
 */

export interface FormCopy {
  severity: Impact;
  /** Title after the form's name, for `n` affected things. */
  title: (n: number, extra?: { kind?: "radio" | "checkbox" | "both"; host?: string | null }) => string;
  why: string;
  fix: string;
  before?: string;
  after?: string;
  helpUrl: string;
}

const s = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const WAI = "https://www.w3.org/WAI/tutorials/forms/";
const UNDERSTANDING = (slug: string) => `https://www.w3.org/WAI/WCAG21/Understanding/${slug}.html`;

export const FORM_COPY: Record<string, FormCopy> = {
  "group-no-legend": {
    severity: "serious",
    title: (n, x) => {
      const what = x?.kind === "radio" ? "radio" : x?.kind === "checkbox" ? "checkbox" : "radio or checkbox";
      return `${s(n, `${what} group`, `${what} groups`)} ${n === 1 ? "has" : "have"} no group label`;
    },
    why: "A screen reader reads \"Yes\", \"No\" or \"Owner\" with no question in front of it, so a blind person cannot tell what they are choosing. People with cognitive disabilities lose the question when the options are far from it.",
    fix: "Wrap each set of related options in a fieldset and put the question in a legend.",
    before: '<p>Who is applying?</p>\n<input type="radio" name="who" id="own"> <label for="own">Owner</label>\n<input type="radio" name="who" id="ten"> <label for="ten">Tenant</label>',
    after: '<fieldset>\n  <legend>Who is applying?</legend>\n  <input type="radio" name="who" id="own"> <label for="own">Owner</label>\n  <input type="radio" name="who" id="ten"> <label for="ten">Tenant</label>\n</fieldset>',
    helpUrl: `${WAI}grouping/`,
  },
  "placeholder-only": {
    severity: "serious",
    title: (n) => `${s(n, "field")} ${n === 1 ? "uses" : "use"} a placeholder as the only label`,
    why: "Placeholder text vanishes as soon as someone types, so people with memory or attention difficulties lose the question. It is usually low contrast, and some screen readers and voice control tools do not treat it as a name.",
    fix: "Add a visible label tied to the field with for and id. The placeholder can stay as an example of the format.",
    before: '<input type="text" name="phone" placeholder="Phone number">',
    after: '<label for="phone">Phone number</label>\n<input type="text" id="phone" name="phone" placeholder="555-555-0100">',
    helpUrl: UNDERSTANDING("labels-or-instructions"),
  },
  "required-not-programmatic": {
    severity: "serious",
    title: (n) => `${s(n, "field")} ${n === 1 ? "looks" : "look"} required but ${n === 1 ? "is" : "are"} not marked required`,
    why: "A red asterisk is only seen. Screen reader users are never told the field is required, so they submit the form, get an error, and have to start looking for the cause.",
    fix: "Add the required attribute and say \"required\" in words. Explain any asterisk at the top of the form, and do not rely on colour alone.",
    before: '<label for="email">Email <span style="color:red">*</span></label>\n<input type="text" id="email">',
    after: '<label for="email">Email <span aria-hidden="true">*</span> (required)</label>\n<input type="email" id="email" required>',
    helpUrl: UNDERSTANDING("labels-or-instructions"),
  },
  "no-autocomplete": {
    severity: "moderate",
    title: (n) => `${s(n, "personal-data field")} ${n === 1 ? "has" : "have"} no autocomplete attribute`,
    why: "Autofill saves people with motor, memory or reading difficulties from retyping their name, address and phone number. Without the attribute, browsers and assistive tools cannot tell what the field is for.",
    fix: "Add the matching autocomplete value to each field about the person filling the form.",
    before: '<label for="email">Email</label>\n<input type="text" id="email" name="email">',
    after: '<label for="email">Email</label>\n<input type="email" id="email" name="email" autocomplete="email">',
    helpUrl: UNDERSTANDING("identify-input-purpose"),
  },
  "error-not-linked": {
    severity: "serious",
    title: (n) => `${s(n, "error message")} ${n === 1 ? "is" : "are"} not tied to ${n === 1 ? "its field" : "their fields"}`,
    why: "A screen reader user who lands on the field is not told what is wrong with it, and may not know an error appeared at all. Sighted users see the message; others hear nothing.",
    fix: "Give each message an id and point at it from its field with aria-describedby, and set aria-invalid on the field. Announce new errors with role=\"alert\" or move focus to an error summary.",
    before: '<input type="text" id="phone">\n<div class="error">Enter a valid phone number</div>',
    after: '<input type="text" id="phone" aria-invalid="true" aria-describedby="phone-err">\n<div class="error" id="phone-err">Enter a valid phone number</div>',
    helpUrl: UNDERSTANDING("error-identification"),
  },
  "no-submit": {
    severity: "critical",
    title: () => "The form has no submit button",
    why: "Keyboard and screen reader users cannot send the form: pressing Enter only works in some cases, and nothing tells them how to finish.",
    fix: "Add a real submit button with a clear name inside the form.",
    before: '<form action="/send">\n  <input type="text" name="q"> <input type="text" name="r">\n  <div class="btn" onclick="send()">Send</div>\n</form>',
    after: '<form action="/send">\n  <input type="text" name="q"> <input type="text" name="r">\n  <button type="submit">Send</button>\n</form>',
    helpUrl: `${WAI}`,
  },
  "positive-tabindex": {
    severity: "moderate",
    title: (n) => `${s(n, "control")} ${n === 1 ? "uses" : "use"} a tabindex above 0`,
    why: "A positive tabindex pulls those controls to the front of the tab order, so keyboard users jump around the form instead of moving down it.",
    fix: "Remove the tabindex, or use tabindex=\"0\" only where an element needs to be reachable. Put the markup in reading order instead.",
    before: '<input name="last" tabindex="2">\n<input name="first" tabindex="1">',
    after: '<input name="first">\n<input name="last">',
    helpUrl: UNDERSTANDING("focus-order"),
  },
  captcha: {
    severity: "serious",
    title: () => "The form has a CAPTCHA: check it by hand",
    why: "Image and puzzle CAPTCHAs block people who are blind, have low vision, dyslexia or a cognitive disability. Some audio alternatives are also hard to use.",
    fix: "Check by hand that there is an accessible alternative (audio, a different kind of test, or no test at all). Prefer an invisible check such as a honeypot field or rate limiting. Have a person try it with a screen reader.",
    helpUrl: UNDERSTANDING("accessible-authentication-minimum"),
  },
  "third-party-form": {
    severity: "moderate",
    title: (_n, x) => `A form from ${x?.host ?? "another company"} is embedded: check by hand`,
    why: "The fields are inside another company's frame, so the scan cannot see their labels, errors or keyboard behavior. The site owner still chose the tool, and residents still have to use it.",
    fix: "Ask the vendor for their accessibility conformance report (VPAT) and a statement of what is supported. Then fill in the form with a keyboard and a screen reader. If it fails, ask the vendor for a fix or offer an accessible alternative way to complete it.",
    helpUrl: WAI,
  },
  "multi-step": {
    severity: "minor",
    title: () => "Multi-step form: check errors, progress and focus by hand",
    why: "On long forms, people can lose their place. Screen reader users need to hear which step they are on, errors, and where focus lands after Next. The scan cannot test this.",
    fix: "Go through every step with a keyboard and a screen reader. Check that the step number is announced, focus moves to the new step's heading, errors say which step they are on, and Back keeps the answers.",
    helpUrl: `${WAI}multi-page/`,
  },
  "file-upload": {
    severity: "minor",
    title: (n) => `${s(n, "file upload")}: check by hand`,
    why: "Upload areas built from drag and drop are often unusable by keyboard, and the accepted file types and sizes are often not said before the person tries.",
    fix: "Check by hand that the upload works with a keyboard and a screen reader, that a visible button is available beside any drag-and-drop area, and that accepted file types and the size limit are written next to the field.",
    helpUrl: UNDERSTANDING("keyboard"),
  },
};
