import type { FormSummary } from "./types.ts";

/**
 * Plain-language copy for the accessibility report, per axe rule.
 * Before/after snippets are only given where one generic example is honest for most sites.
 */

export interface RuleCopy {
  /** One plain sentence: what is wrong. */
  title: string;
  /** Who is affected and why it matters. */
  why: string;
  fix: string;
  before?: string;
  after?: string;
}

export const RULE_COPY: Record<string, RuleCopy> = {
  label: {
    title: "Form fields have no label",
    why: "Screen reader users hear \"edit text\" with no idea what to type. Voice control users cannot say the field's name to move to it.",
    fix: "Give each field a visible label tied to it with for and id. A placeholder is not a label.",
    before: '<input type="text" id="email" placeholder="Email">',
    after: '<label for="email">Email</label>\n<input type="text" id="email">',
  },
  "select-name": {
    title: "Drop-down lists have no label",
    why: "Screen reader users hear \"combo box\" with no idea what the list is for.",
    fix: "Give each drop-down a visible label tied to it with for and id.",
    before: '<select id="dept">…</select>',
    after: '<label for="dept">Department</label>\n<select id="dept">…</select>',
  },
  "button-name": {
    title: "Buttons have no name",
    why: "Screen reader users hear only \"button\" and cannot tell what it does. Icon-only buttons are the usual cause.",
    fix: "Add visible text to the button, or an aria-label that says what it does. Hide the icon itself from screen readers.",
    before: '<button class="menu-toggle"><svg>…</svg></button>',
    after: '<button class="menu-toggle" aria-label="Menu"><svg aria-hidden="true">…</svg></button>',
  },
  "link-name": {
    title: "Links have no name",
    why: "Screen reader users hear \"link\" and the web address, or nothing, so they cannot tell where it goes. Icon-only links are the usual cause.",
    fix: "Add link text, or an aria-label that names where the link goes. Hide the icon itself from screen readers.",
    before: '<a href="https://facebook.com/ourcity"><i class="icon-facebook"></i></a>',
    after: '<a href="https://facebook.com/ourcity" aria-label="Facebook"><i class="icon-facebook" aria-hidden="true"></i></a>',
  },
  "image-alt": {
    title: "Images have no text alternative",
    why: "Screen reader users miss what the image shows, or hear its file name read out.",
    fix: "Add alt text that says what the image means in this place. Use an empty alt for images that are only decoration.",
    before: '<img src="council.jpg">',
    after: '<img src="council.jpg" alt="City council members at the March meeting">',
  },
  "input-image-alt": {
    title: "Image buttons have no text alternative",
    why: "Screen reader users cannot tell what the button does.",
    fix: "Add alt text that says what the button does, such as \"Search\".",
    before: '<input type="image" src="go.png">',
    after: '<input type="image" src="go.png" alt="Search">',
  },
  "link-in-text-block": {
    title: "Links in text are told apart by color only",
    why: "People who cannot see the color difference, including many with color blindness or low vision, cannot find the links in a paragraph.",
    fix: "Underline links in body text, or add another cue that is not color. This is usually one stylesheet rule.",
    before: "main a { text-decoration: none; }",
    after: "main p a, main li a { text-decoration: underline; }",
  },
  "label-content-name-mismatch": {
    title: "The visible label does not match the name read to assistive technology",
    why: "Voice control users say what they see (\"click Search\") and nothing happens, because the hidden name is different.",
    fix: "Make the aria-label start with the visible words, or remove the aria-label so the visible text is the name.",
    before: '<a href="/search" aria-label="Find things on our site">Search</a>',
    after: '<a href="/search">Search</a>',
  },
  "meta-viewport": {
    title: "The page stops people from zooming in on a phone",
    why: "People with low vision cannot pinch to zoom in to read.",
    fix: "Remove maximum-scale and user-scalable=no from the viewport tag.",
    before: '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">',
    after: '<meta name="viewport" content="width=device-width, initial-scale=1">',
  },
  "html-has-lang": {
    title: "The page does not say what language it is in",
    why: "Screen readers may read the page with the wrong voice and pronunciation.",
    fix: "Set the language on the html element. It is usually one line in the site template.",
    before: "<html>",
    after: '<html lang="en">',
  },
  "html-lang-valid": {
    title: "The page's language code is not valid",
    why: "Screen readers may read the page with the wrong voice and pronunciation.",
    fix: "Use a real language code on the html element, such as en or es.",
    before: '<html lang="english">',
    after: '<html lang="en">',
  },
  "document-title": {
    title: "The page has no title",
    why: "The title is the first thing a screen reader says, and what shows in tabs and bookmarks. Without it people cannot tell pages apart.",
    fix: "Give every page a title that says what the page is, then the site name.",
    before: "<head>\n  …\n</head>",
    after: "<head>\n  <title>Pay a utility bill | City of Example</title>\n</head>",
  },
  "color-contrast": {
    title: "Text is too faint against its background",
    why: "People with low vision, older readers, and anyone on a phone in sunlight cannot read it.",
    fix: "Darken the text or lighten the background until normal text reaches a 4.5:1 contrast ratio and large text 3:1. Change the color in the stylesheet, so every place that uses it is fixed at once.",
  },
  "frame-title": {
    title: "Embedded frames have no title",
    why: "Screen reader users cannot tell what an embedded map, video or form is before going into it.",
    fix: "Give each iframe a title that says what it holds.",
    before: '<iframe src="https://www.youtube.com/embed/…"></iframe>',
    after: '<iframe src="https://www.youtube.com/embed/…" title="Video: City council meeting, March 4"></iframe>',
  },
  bypass: {
    title: "There is no way to skip past the menu to the main content",
    why: "Keyboard and screen reader users have to go through every menu link on every page before reaching the content.",
    fix: "Add a \"Skip to main content\" link as the first thing on the page, pointing at the main content.",
    before: "<body>\n  <header>…</header>\n  <main>…</main>",
    after: '<body>\n  <a class="skip-link" href="#main">Skip to main content</a>\n  <header>…</header>\n  <main id="main">…</main>',
  },
  "aria-hidden-focus": {
    title: "Hidden content can still be reached with the keyboard",
    why: "Keyboard and screen reader users land on things they cannot see or hear, with no idea where they are.",
    fix: "When content is hidden with aria-hidden, also take its links and buttons out of the tab order, or stop hiding it.",
  },
  "nested-interactive": {
    title: "Controls are placed inside other controls",
    why: "Screen readers may skip the inner control, so people cannot reach it.",
    fix: "Move the inner link or button out, so each control stands on its own.",
  },
  "scrollable-region-focusable": {
    title: "A scrolling area cannot be scrolled with the keyboard",
    why: "Keyboard users cannot read the content that is out of view.",
    fix: "Let the area take keyboard focus (tabindex=\"0\" with a label), or remove the inner scroll.",
  },
  "video-caption": {
    title: "A video has no captions",
    why: "People who are Deaf or hard of hearing miss everything that is said.",
    fix: "Add a captions track with accurate captions.",
    before: '<video src="meeting.mp4" controls></video>',
    after: '<video src="meeting.mp4" controls>\n  <track kind="captions" src="meeting.en.vtt" srclang="en" label="English">\n</video>',
  },
};

/** WCAG 2.1 success criteria for common axe rules. Rules not listed get none rather than a guess. */
export const RULE_WCAG: Record<string, string[]> = {
  "area-alt": ["2.4.4", "4.1.2"],
  "aria-allowed-attr": ["4.1.2"],
  "aria-command-name": ["4.1.2"],
  "aria-hidden-body": ["4.1.2"],
  "aria-hidden-focus": ["4.1.2"],
  "aria-input-field-name": ["4.1.2"],
  "aria-meter-name": ["1.1.1"],
  "aria-progressbar-name": ["1.1.1"],
  "aria-required-attr": ["4.1.2"],
  "aria-required-children": ["1.3.1"],
  "aria-required-parent": ["1.3.1"],
  "aria-roles": ["4.1.2"],
  "aria-toggle-field-name": ["4.1.2"],
  "aria-tooltip-name": ["4.1.2"],
  "aria-valid-attr": ["4.1.2"],
  "aria-valid-attr-value": ["4.1.2"],
  "autocomplete-valid": ["1.3.5"],
  blink: ["2.2.2"],
  "button-name": ["4.1.2"],
  bypass: ["2.4.1"],
  "color-contrast": ["1.4.3"],
  "definition-list": ["1.3.1"],
  dlitem: ["1.3.1"],
  "document-title": ["2.4.2"],
  "duplicate-id-aria": ["4.1.2"],
  "form-field-multiple-labels": ["3.3.2"],
  "frame-focusable-content": ["2.1.1"],
  "frame-title": ["4.1.2"],
  "frame-title-unique": ["4.1.2"],
  "html-has-lang": ["3.1.1"],
  "html-lang-valid": ["3.1.1"],
  "html-xml-lang-mismatch": ["3.1.1"],
  "image-alt": ["1.1.1"],
  "input-button-name": ["4.1.2"],
  "input-image-alt": ["1.1.1", "4.1.2"],
  label: ["1.3.1", "4.1.2"],
  "label-content-name-mismatch": ["2.5.3"],
  "link-in-text-block": ["1.4.1"],
  "link-name": ["2.4.4", "4.1.2"],
  list: ["1.3.1"],
  listitem: ["1.3.1"],
  marquee: ["2.2.2"],
  "meta-refresh": ["2.2.1"],
  "meta-viewport": ["1.4.4"],
  "nested-interactive": ["4.1.2"],
  "no-autoplay-audio": ["1.4.2"],
  "object-alt": ["1.1.1"],
  "role-img-alt": ["1.1.1"],
  "scrollable-region-focusable": ["2.1.1"],
  "select-name": ["1.3.1", "4.1.2"],
  "server-side-image-map": ["2.1.1"],
  "svg-img-alt": ["1.1.1"],
  "td-headers-attr": ["1.3.1"],
  "th-has-data-cells": ["1.3.1"],
  "valid-lang": ["3.1.2"],
  "video-caption": ["1.2.2"],
};

export function wcagFor(ruleId: string): string[] {
  return RULE_WCAG[ruleId] ?? [];
}

/** Copy for rules without their own entry. The axe help text is the title. */
export const FALLBACK_WHY =
  "Some people using a screen reader, the keyboard, or other assistive technology may not be able to use this part of the page.";
export const FALLBACK_FIX = "Follow the axe guidance linked below for this rule.";

/* ---------- Fillable PDF forms ---------- */

/** Issue codes that are a real barrier. "fillable-missing" is a question for the owner, not a failure. */
export function pdfFormProblems(form: FormSummary | undefined): FormSummary["issues"] {
  return (form?.issues ?? []).filter((i) => i.code !== "fillable-missing");
}

const nounFields = (n: number) => `${n} fillable ${n === 1 ? "field" : "fields"}`;

const FORM_WHY: Record<string, (n: number, total: number) => string> = {
  "no-label": (n, total) =>
    `${n} of ${total} fields have no label, so screen reader users hear "edit text" with no idea what to type. Voice control users cannot say a field's name to reach it.`,
  "no-structure": () => "The fields are not tagged as part of the page, so a screen reader may skip them or read them out of order.",
  "tab-order": () => "Keyboard users pressing Tab may jump around the page instead of moving down the form in order.",
  "no-required-mark": () => "The form says some answers are required, but no field is marked that way, so a screen reader never announces which ones.",
  xfa: () => "It is a dynamic (XFA) form. Many screen readers and PDF viewers cannot open these at all.",
};

const FORM_FIX: Record<string, string> = {
  "no-label": "In Acrobat, choose Prepare a Form, open each field's Properties, and write its question in the Tooltip box (for example \"Applicant phone number\"). Buttons need a caption or tooltip too.",
  "no-structure": "Tag the document (Accessibility > Autotag), then in the Tags panel make sure each field sits in a Form element (Tags > Find > Unmarked annotations, then Tag Annotations).",
  "tab-order": "In the Pages panel, select all pages, open Page Properties, and set Tab Order to Use Document Structure.",
  "no-required-mark": "Open each must-answer field's Properties and tick Required, and also put \"(required)\" in its tooltip.",
  xfa: "Rebuild it as a standard PDF form (Acrobat can save a static copy) or as a web form. Dynamic forms cannot be fixed by adding tags.",
};

/** Name of a file for a sentence: "01-permit-application-form.pdf" becomes "Permit application form". */
export function readableFileName(file: string): string {
  const base = file.replace(/\.pdf$/i, "").replace(/^\d+[-_ ]+/, "").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return base ? base[0].toUpperCase() + base.slice(1) : file;
}

export interface FormCopy {
  title: string;
  why: string;
  fix: string;
  wcag: string[];
  /** True when the form is bad enough that a web form is worth suggesting. */
  heavy: boolean;
}

/** Title, why and fix for a PDF that has a form with real problems. Null when it has none. */
export function pdfFormCopy(form: FormSummary, file: string, inUse: boolean): FormCopy | null {
  const problems = pdfFormProblems(form);
  if (problems.length === 0) return null;
  const total = form.fieldCount;
  const name = readableFileName(file);
  const noLabel = problems.find((i) => i.code === "no-label");
  const xfa = problems.find((i) => i.code === "xfa");

  let title: string;
  if (noLabel) title = `${name} has ${nounFields(total)} and ${noLabel.count === total ? (total === 1 ? "it has" : total === 2 ? "both have" : `all ${total} have`) : `${noLabel.count} have`} no label`;
  else if (xfa) title = `${name} is a dynamic form that screen readers may not open`;
  else title = `${name} has ${nounFields(total)} and ${problems.length === 1 ? "one problem" : `${problems.length} problems`} with how they are set up`;

  const why = problems.map((i) => FORM_WHY[i.code]?.(i.count, total) ?? i.text).join(" ");
  const steps = problems.map((i) => FORM_FIX[i.code]).filter(Boolean);
  let fix = steps.join(" ");
  if (noLabel?.fields.length) {
    const more = noLabel.count - noLabel.fields.length;
    fix += ` Fields to label include: ${noLabel.fields.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
  }
  const heavy = !!xfa || (!!noLabel && noLabel.count * 2 >= total) || problems.length >= 3;
  if (inUse && heavy) fix += " Or replace it with a web form: that is often less work than repairing a long PDF form, and works better on phones.";
  return { title, why, fix, wcag: [...new Set(problems.flatMap((i) => i.wcag))], heavy };
}
