/**
 * Builds four test PDFs for the scanner, each in a different triage category.
 * Run from the scanner folder:  npx tsx fixtures/pdfs/build.ts
 *
 *   01-permit-application-form.pdf    untagged, with form fields that have no labels
 *   02-budget-report-tagged.pdf       tagged, with title and language: still needs a hand check
 *   03-council-minutes-scan.pdf       page images with no text layer
 *   04-service-guide-bad-tags.pdf     tagged, but missing title and language, with bad structure
 *
 * The HTML-based files use Chromium's own tagged-PDF output, so their structure is what a real
 * export produces. Nothing here is a claim about what a given checker will say about them.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import type { Browser } from "playwright";
import { PDFDict, PDFDocument, PDFName, StandardFonts, rgb } from "pdf-lib";
import { analyzePdf, triage } from "../../src/pdf.ts";

const OUT = fileURLToPath(new URL("./", import.meta.url));

const svg = (body: string, w: number, h: number) =>
  "data:image/svg+xml;base64," + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`).toString("base64");

async function htmlToPdf(browser: Browser, html: string, tagged: boolean): Promise<Uint8Array> {
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: "load" });
  const bytes = await page.pdf({ format: "Letter", printBackground: true, tagged, margin: { top: "0.8in", bottom: "0.8in", left: "0.9in", right: "0.9in" } });
  await page.close();
  return new Uint8Array(bytes);
}

/* ---------------------------------------------------------------- 1. untagged permit form */

async function permitForm(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const form = doc.getForm();
  const ink = rgb(0.1, 0.1, 0.1);
  const line = rgb(0.55, 0.55, 0.55);

  const header = (page: ReturnType<typeof doc.addPage>, n: number) => {
    page.drawRectangle({ x: 0, y: 742, width: 612, height: 50, color: rgb(0.08, 0.28, 0.24) });
    page.drawText("CITY OF SANTA ROSITA", { x: 40, y: 762, size: 14, font: bold, color: rgb(1, 1, 1) });
    page.drawText("Land Use Department · Building Permit Application", { x: 40, y: 748, size: 9, font, color: rgb(0.85, 0.92, 0.9) });
    page.drawText(`Page ${n} of 3`, { x: 520, y: 20, size: 8, font, color: line });
  };
  const label = (page: ReturnType<typeof doc.addPage>, text: string, x: number, y: number) => page.drawText(text, { x, y, size: 8, font, color: ink });
  const text = (page: ReturnType<typeof doc.addPage>, name: string, x: number, y: number, w: number, h = 18) => {
    const f = form.createTextField(name);
    f.addToPage(page, { x, y, width: w, height: h, borderColor: line, borderWidth: 0.75 });
  };

  // Page 1: applicant and property
  const p1 = doc.addPage([612, 792]);
  header(p1, 1);
  p1.drawText("Section A. Applicant", { x: 40, y: 710, size: 12, font: bold, color: ink });
  label(p1, "Full name", 40, 690); text(p1, "applicant_name", 40, 668, 250);
  label(p1, "Phone", 310, 690); text(p1, "applicant_phone", 310, 668, 120);
  label(p1, "Email", 440, 690); text(p1, "applicant_email", 440, 668, 130);
  label(p1, "Mailing address", 40, 648); text(p1, "applicant_address", 40, 626, 530);
  label(p1, "City", 40, 606); text(p1, "applicant_city", 40, 584, 250);
  label(p1, "State", 310, 606); text(p1, "applicant_state", 310, 584, 60);
  label(p1, "ZIP", 390, 606); text(p1, "applicant_zip", 390, 584, 80);

  p1.drawText("Section B. Applicant is the", { x: 40, y: 550, size: 12, font: bold, color: ink });
  const role = form.createRadioGroup("applicant_role");
  ["Owner", "Contractor", "Agent of owner"].forEach((name, i) => {
    role.addOptionToPage(name, p1, { x: 40 + i * 150, y: 520, width: 14, height: 14, borderColor: line, borderWidth: 0.75 });
    p1.drawText(name, { x: 60 + i * 150, y: 523, size: 9, font, color: ink });
  });

  p1.drawText("Section C. Property", { x: 40, y: 480, size: 12, font: bold, color: ink });
  label(p1, "Site address", 40, 460); text(p1, "site_address", 40, 438, 330);
  label(p1, "Parcel number (UPC)", 390, 460); text(p1, "parcel_number", 390, 438, 180);
  label(p1, "Zoning district", 40, 418);
  const zoning = form.createDropdown("zoning_district");
  zoning.addOptions(["R-1 Residential", "R-2 Residential", "C-1 Commercial", "C-2 Commercial", "I-1 Industrial", "Historic overlay"]);
  zoning.addToPage(p1, { x: 40, y: 396, width: 180, height: 18, borderColor: line, borderWidth: 0.75 });
  label(p1, "Lot area (sq ft)", 240, 418); text(p1, "lot_area", 240, 396, 100);
  label(p1, "Within historic district?", 360, 418);
  const hist = form.createCheckBox("historic_yes");
  hist.addToPage(p1, { x: 360, y: 398, width: 14, height: 14, borderColor: line, borderWidth: 0.75 });
  p1.drawText("Yes", { x: 380, y: 401, size: 9, font, color: ink });
  const histNo = form.createCheckBox("historic_no");
  histNo.addToPage(p1, { x: 420, y: 398, width: 14, height: 14, borderColor: line, borderWidth: 0.75 });
  p1.drawText("No", { x: 440, y: 401, size: 9, font, color: ink });

  p1.drawText("Applicants within a historic district must also file Form HD-2 and attend a design review.", { x: 40, y: 360, size: 8, font, color: rgb(0.5, 0.2, 0.1) });
  // A key instruction conveyed only by color and position, with no text equivalent.
  p1.drawRectangle({ x: 40, y: 310, width: 530, height: 36, color: rgb(1, 0.95, 0.8), borderColor: rgb(0.8, 0.5, 0), borderWidth: 1 });
  p1.drawText("Fields marked with a red border are required.", { x: 52, y: 324, size: 9, font: bold, color: rgb(0.5, 0.25, 0) });

  // Page 2: project, with a fee table drawn as lines
  const p2 = doc.addPage([612, 792]);
  header(p2, 2);
  p2.drawText("Section D. Project", { x: 40, y: 710, size: 12, font: bold, color: ink });
  p2.drawText("Type of work (check all that apply)", { x: 40, y: 690, size: 9, font, color: ink });
  ["New construction", "Addition", "Alteration", "Demolition", "Electrical", "Plumbing", "Mechanical", "Solar"].forEach((name, i) => {
    const col = i % 4, row = Math.floor(i / 4);
    const box = form.createCheckBox("work_" + name.toLowerCase().replace(/\s+/g, "_"));
    box.addToPage(p2, { x: 40 + col * 135, y: 662 - row * 24, width: 14, height: 14, borderColor: line, borderWidth: 0.75 });
    p2.drawText(name, { x: 60 + col * 135, y: 665 - row * 24, size: 9, font, color: ink });
  });
  label(p2, "Describe the work", 40, 600);
  const desc = form.createTextField("work_description");
  desc.enableMultiline();
  desc.addToPage(p2, { x: 40, y: 520, width: 530, height: 72, borderColor: line, borderWidth: 0.75 });
  label(p2, "Estimated valuation ($)", 40, 500); text(p2, "valuation", 40, 478, 150);
  label(p2, "Proposed start date", 210, 500); text(p2, "start_date", 210, 478, 110);
  label(p2, "Proposed completion", 340, 500); text(p2, "end_date", 340, 478, 110);

  p2.drawText("Fee schedule", { x: 40, y: 440, size: 12, font: bold, color: ink });
  const rows: [string, string, string][] = [
    ["Valuation", "Plan review", "Permit fee"],
    ["$1 – $2,000", "$45", "$60"],
    ["$2,001 – $25,000", "$120", "$60 + $14 per $1,000 over $2,000"],
    ["$25,001 – $100,000", "$280", "$382 + $11 per $1,000 over $25,000"],
    ["Over $100,000", "$500", "$1,207 + $8 per $1,000 over $100,000"],
  ];
  const colX = [40, 200, 320, 570];
  rows.forEach((r, i) => {
    const y = 410 - i * 24;
    if (i === 0) p2.drawRectangle({ x: 40, y: y - 6, width: 530, height: 22, color: rgb(0.9, 0.93, 0.91) });
    r.forEach((cell, c) => p2.drawText(cell, { x: colX[c] + 6, y, size: 9, font: i === 0 ? bold : font, color: ink }));
    p2.drawLine({ start: { x: 40, y: y - 6 }, end: { x: 570, y: y - 6 }, thickness: 0.5, color: line });
  });
  colX.forEach((x) => p2.drawLine({ start: { x, y: 426 }, end: { x, y: 410 - 4 * 24 - 6 }, thickness: 0.5, color: line }));
  p2.drawText("Fees are due when the application is submitted. Plan review fees are not refundable.", { x: 40, y: 270, size: 8, font, color: ink });

  // Page 3: certification and signature
  const p3 = doc.addPage([612, 792]);
  header(p3, 3);
  p3.drawText("Section E. Certification", { x: 40, y: 710, size: 12, font: bold, color: ink });
  const cert = "I certify that the information on this application is correct, that I am authorized to apply for this permit, and that all work will follow the City's adopted codes. I understand that a permit does not authorize work that violates any law.";
  const words = cert.split(" ");
  let lineText = "", y = 686;
  for (const w of words) {
    if (font.widthOfTextAtSize(lineText + " " + w, 9) > 520) { p3.drawText(lineText, { x: 40, y, size: 9, font, color: ink }); y -= 13; lineText = w; }
    else lineText = (lineText + " " + w).trim();
  }
  p3.drawText(lineText, { x: 40, y, size: 9, font, color: ink });
  p3.drawLine({ start: { x: 40, y: 560 }, end: { x: 330, y: 560 }, thickness: 0.75, color: ink });
  p3.drawText("Signature (sign on paper after printing)", { x: 40, y: 548, size: 8, font, color: ink });
  label(p3, "Date", 360, 566); text(p3, "sign_date", 360, 540, 120);
  label(p3, "Printed name", 40, 520); text(p3, "printed_name", 40, 498, 290);
  p3.drawText("Office use only", { x: 40, y: 440, size: 10, font: bold, color: line });
  p3.drawRectangle({ x: 40, y: 340, width: 530, height: 88, borderColor: line, borderWidth: 0.75, color: rgb(0.96, 0.96, 0.96) });
  label(p3, "Permit no.", 52, 410); text(p3, "office_permit_no", 52, 388, 120);
  label(p3, "Received by", 190, 410); text(p3, "office_received_by", 190, 388, 150);
  label(p3, "Reviewed", 360, 410); text(p3, "office_reviewed", 360, 388, 100);

  // No title, no language, no tags: this is how a form exported from a layout tool often arrives.
  return doc.save();
}

/* ---------------------------------------------------------------- 2. tagged budget report */

const DEPTS = ["Public Works", "Utilities", "Police", "Fire and Rescue", "Parks and Recreation", "Library", "Planning and Land Use", "Finance", "City Clerk", "Community Services"];
const money = (n: number) => "$" + n.toLocaleString("en-US");

function budgetHtml(): string {
  const rnd = (seed: number) => () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const r = rnd(7);
  const rows = DEPTS.map((d) => {
    const base = Math.round((1.2 + r() * 9) * 1_000_000 / 1000) * 1000;
    return { d, fy26: base, fy27: Math.round(base * (0.96 + r() * 0.14) / 1000) * 1000 };
  });
  const total26 = rows.reduce((a, x) => a + x.fy26, 0), total27 = rows.reduce((a, x) => a + x.fy27, 0);
  const max = Math.max(...rows.map((x) => x.fy27));
  const bars = rows.map((x, i) => {
    const w = Math.round((x.fy27 / max) * 330);
    return `<text x="0" y="${22 + i * 28}" font-size="11" font-family="Arial" fill="#1f2d29">${x.d}</text><rect x="150" y="${10 + i * 28}" width="${w}" height="16" fill="#1f6b56"/><text x="${156 + w}" y="${23 + i * 28}" font-size="11" font-family="Arial" fill="#1f2d29">${money(x.fy27)}</text>`;
  }).join("");
  const chart = svg(bars, 620, 300);
  const sections = [
    ["Revenue", "revenue", "Gross receipts tax remains the largest source of general fund revenue. The forecast assumes 2.1 percent growth, below the five-year average, because of softer retail activity in the second half of FY2026."],
    ["Expenditures by department", "expenditures", "Departmental requests were reduced by 3.4 percent on average. Personnel costs are 71 percent of general fund spending. The table below lists the adopted amounts."],
    ["Capital projects", "capital", "The six-year capital plan prioritizes water main replacement, the Midtown connection and two fire station roofs. Projects funded by bond proceeds are shown separately from projects funded by operating transfers."],
    ["Debt and reserves", "debt", "The general fund reserve is projected at 16.4 percent of expenditures, above the 15 percent policy floor. No new general obligation debt is proposed this year."],
    ["Staffing", "staffing", "The budget funds 1,184 full-time positions, a net increase of 9. Most additions are in Utilities and Public Works."],
    ["How to read this document", "reading", "Amounts are in whole dollars. Percentages are rounded to one decimal place. Fiscal years run July 1 through June 30."],
  ] as const;
  const filler = (t: string) => `<p>${t}</p><p>Council reviewed this section at its work sessions on March 4 and March 18. Written comments from the public were accepted through April 10 and are on file with the City Clerk. Where a figure differs from the preliminary budget, the change is noted in the text that follows.</p>`;
  const secs = sections.map(([h, id, t], i) => {
    const extra =
      id === "expenditures"
        ? `<table><caption>Table 1. General fund expenditures by department, FY2026 and FY2027 (dollars)</caption>
            <thead><tr><th scope="col">Department</th><th scope="col">FY2026 adopted</th><th scope="col">FY2027 proposed</th><th scope="col">Change</th></tr></thead>
            <tbody>${rows.map((x) => `<tr><th scope="row">${x.d}</th><td>${money(x.fy26)}</td><td>${money(x.fy27)}</td><td>${(((x.fy27 - x.fy26) / x.fy26) * 100).toFixed(1)}%</td></tr>`).join("")}</tbody>
            <tfoot><tr><th scope="row">Total</th><td>${money(total26)}</td><td>${money(total27)}</td><td>${(((total27 - total26) / total26) * 100).toFixed(1)}%</td></tr></tfoot></table>
           <figure><img src="${chart}" alt="Bar chart of proposed FY2027 spending by department. Public Works, Utilities and Police are the three largest; the Library and City Clerk are the smallest." width="560">
           <figcaption>Figure 1. Proposed FY2027 general fund spending by department.</figcaption></figure>`
        : id === "revenue"
          ? `<h3>Major sources</h3><ul><li>Gross receipts tax: 44 percent</li><li>Property tax: 21 percent</li><li>Lodgers' tax: 11 percent</li><li>Charges for services: 9 percent</li><li>Other: 15 percent</li></ul>
             <h3>Risks to the forecast</h3><ol><li>Federal funding changes</li><li>Construction slowdowns</li><li>Tourism volatility</li></ol>`
          : id === "capital"
            ? `<table><caption>Table 2. Capital projects over $1 million</caption><thead><tr><th scope="col">Project</th><th scope="col">Funding source</th><th scope="col">Start</th><th scope="col">Budget</th></tr></thead>
               <tbody><tr><th scope="row">Water main replacement, Phase 3</th><td>Utility bonds</td><td>FY2027</td><td>$8,400,000</td></tr><tr><th scope="row">Midtown connection</th><td>State grant and transfer</td><td>FY2027</td><td>$5,900,000</td></tr><tr><th scope="row">Fire Station 3 roof</th><td>Capital fund</td><td>FY2027</td><td>$1,250,000</td></tr><tr><th scope="row">Library entry ramp</th><td>CDBG</td><td>FY2028</td><td>$1,100,000</td></tr></tbody></table>`
            : filler("");
    return `<section id="${id}"><h2>${i + 1}. ${h}</h2><p>${t}</p>${extra}${id === "revenue" || id === "capital" ? "" : filler("")}</section>`;
  }).join("");

  return `<!doctype html><html lang="en-US"><head><meta charset="utf-8"><title>City of Santa Rositata FY2027 Proposed Budget Summary</title>
  <style>
   body{font:11pt/1.5 Georgia,serif;color:#1a2421}
   h1{font:700 26pt/1.2 Georgia,serif;margin:0 0 6pt} h2{font:700 17pt/1.25 Georgia,serif;margin:0 0 8pt;color:#14493d}
   h3{font:700 12.5pt/1.3 Georgia,serif;margin:16pt 0 4pt}
   .sub{color:#444;margin:0 0 28pt} section{break-before:page}
   table{border-collapse:collapse;width:100%;margin:12pt 0;font:10pt/1.4 Arial,sans-serif} caption{text-align:left;font-weight:700;padding-bottom:5pt}
   th,td{border:1px solid #9aa;padding:4pt 6pt;text-align:left} td{text-align:right} thead th{background:#e6eeea} tfoot th,tfoot td{font-weight:700;background:#f1f5f3}
   figure{margin:14pt 0} figcaption{font:9.5pt Arial,sans-serif;color:#333} a{color:#0b4f8a}
  </style></head><body>
  <h1>FY2027 Proposed Budget Summary</h1><p class="sub">City of Santa Rositata · Prepared by the Finance Department · April 2026</p>
  <p>This summary describes the proposed general fund budget for the fiscal year beginning July 1, 2026. The full line-item budget is available from the <a href="https://example.gov/finance/budget">Finance Department budget page</a>.</p>
  <nav aria-label="Contents"><h2>Contents</h2><ol>${sections.map(([h, id]) => `<li><a href="#${id}">${h}</a></li>`).join("")}</ol></nav>
  ${secs}</body></html>`;
}

/* ---------------------------------------------------------------- 3. scanned council minutes */

const MINUTES_PAGES = [
  `<h2>CITY COUNCIL REGULAR MEETING</h2><p class="c">City Hall Council Chambers · 200 Lincoln Avenue<br>Tuesday, March 11, 2025 · 6:00 p.m.</p>
   <p><b>1. CALL TO ORDER.</b> Mayor Alvarez called the meeting to order at 6:02 p.m.</p>
   <p><b>2. ROLL CALL.</b> Present: Mayor Alvarez; Councilors Baca, Chavez, Duran, Ortega, Romero, Salazar, Trujillo. Absent: none. A quorum was present.</p>
   <p><b>3. PLEDGE OF ALLEGIANCE AND LAND ACKNOWLEDGEMENT.</b></p>
   <p><b>4. APPROVAL OF AGENDA.</b> Councilor Duran moved to approve the agenda as amended, removing item 9(c). Councilor Ortega seconded. <i>Motion carried 8–0.</i></p>
   <p><b>5. APPROVAL OF CONSENT CALENDAR.</b> The consent calendar, items 5(a) through 5(f), was approved without discussion on a motion by Councilor Baca, seconded by Councilor Salazar. <i>Motion carried 8–0.</i></p>`,
  `<p><b>6. PUBLIC COMMENT.</b> Eleven members of the public spoke. Topics included: the proposed Midtown connection (4), bus service hours (3), short-term rental enforcement (2), and the library renovation schedule (2). Written comments were entered into the record.</p>
   <p><b>7. PRESENTATIONS.</b></p><p class="i">(a) Fire Chief Moreno presented the 2024 annual report. Calls for service rose 6.2 percent. Average response time was 5 minutes 41 seconds.<br>(b) Parks Director Lujan presented the trail master plan and asked for council direction on the Rail Trail extension.</p>
   <p><b>8. PUBLIC HEARING — Ordinance 2025-14.</b> An ordinance amending Section 14-8 of the City Code to allow accessory dwelling units on lots of 5,000 square feet or more in the R-1 and R-2 districts. Planner Gallegos summarized the staff report. The Planning Commission recommended approval 5–1.</p>
   <p>Six people spoke in favor and three against. Concerns raised included parking and neighborhood character.</p>`,
  `<p>Councilor Romero moved to approve Ordinance 2025-14 with an amendment requiring one off-street parking space for each new unit. Councilor Chavez seconded.</p>
   <table class="v"><tr><th>Councilor</th><th>Vote</th><th>Councilor</th><th>Vote</th></tr>
   <tr><td>Baca</td><td>Yes</td><td>Romero</td><td>Yes</td></tr><tr><td>Chavez</td><td>Yes</td><td>Salazar</td><td>No</td></tr>
   <tr><td>Duran</td><td>Yes</td><td>Trujillo</td><td>Yes</td></tr><tr><td>Ortega</td><td>No</td><td>Mayor Alvarez</td><td>Yes</td></tr></table>
   <p><i>Motion carried 6–2.</i></p>
   <p><b>9. BUSINESS ITEMS.</b></p><p class="i">(a) Resolution 2025-31, adopting the City's Title VI plan. Approved 8–0.<br>(b) Resolution 2025-32, authorizing a grant application to the State for the Henry Lynch Road reconstruction, total project cost $4,350,000 with a 25 percent local match. Approved 8–0.</p>`,
  `<p><b>10. COMMITTEE REPORTS.</b> Finance Committee Chair Duran reported that the FY2026 midyear budget amendment will come to council in April. The Public Works and Utilities Committee did not meet.</p>
   <p><b>11. MATTERS FROM THE CITY MANAGER.</b> The City Manager reported on the water main break on Cerrillos Road, which was repaired within nine hours, and on the opening of applications for the summer youth program.</p>
   <p><b>12. MATTERS FROM THE CITY ATTORNEY.</b> No report. Council did not go into executive session.</p>
   <p><b>13. MATTERS FROM THE MAYOR AND COUNCIL.</b> Councilor Trujillo asked for an update on streetlight outages in District 4. Councilor Ortega asked staff to return with options for extending evening library hours.</p>`,
  `<p><b>14. ADJOURNMENT.</b> There being no further business, the meeting adjourned at 9:47 p.m.</p>
   <p class="sig">Approved: ____________________________<br>Mayor</p>
   <p class="sig">Attest: ____________________________<br>City Clerk</p>
   <p class="small">Minutes prepared by the Office of the City Clerk. These minutes are a summary, not a transcript. The audio recording is available on request.</p>`,
];

function scanHtml(inner: string, n: number, seed: number): string {
  const tilt = (((seed * 37) % 13) - 6) / 10; // between -0.6 and +0.6 degrees
  const dx = ((seed * 53) % 17) - 8;
  return `<!doctype html><html><head><style>
   html,body{margin:0;background:#cfcac0}
   .sheet{position:relative;width:816px;height:1056px;overflow:hidden;background:#cfcac0}
   .paper{position:absolute;left:${24 + dx}px;top:20px;width:768px;height:1016px;background:linear-gradient(100deg,#f3f0e6,#ece8da 60%,#e4dfcf);transform:rotate(${tilt}deg);box-shadow:0 0 14px #0006;padding:70px 76px;box-sizing:border-box;font:15.5px/1.55 "Courier New",monospace;color:#262320;filter:contrast(1.08) blur(0.5px)}
   h2{font:700 21px/1.3 "Courier New",monospace;text-align:center;margin:0 0 6px} .c{text-align:center;margin:0 0 22px} p{margin:0 0 14px} .i{padding-left:22px}
   table.v{border-collapse:collapse;margin:6px 0 14px;font-size:14px} .v th,.v td{border:1px solid #444;padding:3px 12px;text-align:left} .sig{margin-top:44px} .small{font-size:12px;margin-top:60px}
   .pn{position:absolute;bottom:34px;right:80px;font-size:12px}
   .noise{position:absolute;inset:0;pointer-events:none;opacity:.22;mix-blend-mode:multiply}
   .edge{position:absolute;left:0;top:0;bottom:0;width:30px;background:linear-gradient(90deg,#0007,transparent)}
  </style></head><body><div class="sheet"><div class="paper">${inner}<div class="pn">- ${n} -</div></div>
  <svg class="noise" width="816" height="1056"><filter id="f"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="${seed}"/><feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#f)"/></svg>
  <div class="edge"></div></div></body></html>`;
}

async function scannedMinutes(browser: Browser): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = await browser.newPage({ viewport: { width: 816, height: 1056 }, deviceScaleFactor: 1.6 });
  for (let i = 0; i < MINUTES_PAGES.length; i++) {
    await page.setContent(scanHtml(MINUTES_PAGES[i], i + 1, i + 3), { waitUntil: "load" });
    const jpg = await page.screenshot({ type: "jpeg", quality: 62 });
    const img = await doc.embedJpg(jpg);
    const p = doc.addPage([612, 792]);
    p.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  }
  await page.close();
  // Images only: no text layer, no tags, no title, no language.
  return doc.save();
}

/* ---------------------------------------------------------------- 4. tagged, but badly */

function guideHtml(): string {
  const photo = (c1: string, c2: string, w = 300, h = 180) =>
    svg(`<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w * 0.7}" cy="${h * 0.35}" r="${h * 0.18}" fill="#ffffff55"/><path d="M0 ${h} L${w * 0.35} ${h * 0.55} L${w * 0.6} ${h * 0.8} L${w * 0.8} ${h * 0.5} L${w} ${h} Z" fill="#00000030"/>`, w, h);
  const icon = (c: string) => svg(`<circle cx="24" cy="24" r="22" fill="${c}"/><path d="M14 26 L22 34 L36 16" stroke="#fff" stroke-width="5" fill="none"/>`, 48, 48);
  const topics: [string, string, string, string][] = [
    ["Water and sewer", "#2c7da0", "#a9d6e5", "Water service starts when you sign up at the Customer Service counter. Bills are sent every month and are due 20 days after the bill date. A late fee of 1.5 percent applies after that."],
    ["Trash and recycling", "#386641", "#a7c957", "Collection is once a week. Put carts at the curb by 6 a.m. Bulky items are picked up twice a year. Call to schedule."],
    ["Parks and trails", "#6a994e", "#f2e8cf", "The City maintains 62 parks and 48 miles of trails. Reservations for pavilions open on January 2 for the year."],
    ["Permits and inspections", "#bc6c25", "#fefae0", "Most work on your home needs a permit. Apply online or in person. Plan review takes 10 business days for most residential projects."],
    ["Library", "#5e548e", "#e0b1cb", "Library cards are free for residents. Cards can be used for books, movies, devices, and to reserve meeting rooms."],
    ["Public safety", "#9b2226", "#ffcdb2", "In an emergency call 911. For non-emergencies call the dispatch center. Fire inspections are free for homeowners."],
  ];
  const secs = topics.map(([h, c1, c2, t], i) => `
    <h1>${h}</h1>
    <table class="layout"><tr><td class="l"><img src="${photo(c1, c2)}" width="230"></td>
    <td class="r"><p>${t}</p><p>For more information <a href="https://example.gov/${h.toLowerCase().replace(/[^a-z]+/g, "-")}">click here</a>. Hours are Monday to Friday, 8 a.m. to 5 p.m.</p></td></tr></table>
    <h1>${h} fees and hours</h1>
    <table class="data"><tr><td><b>Service</b></td><td><b>Fee</b></td><td><b>When</b></td><td><b>Where</b></td></tr>
    ${[["New account", `$${25 + i * 5}`, "Weekdays", "Counter 2"], ["Transfer", "$15", "Weekdays", "Counter 2"], ["After-hours", `$${40 + i * 10}`, "By appointment", "Phone"], ["Senior discount", "50% off", "Ask at counter", "Counter 1"]]
      .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</table>
    <h1>Contact</h1>
    <p class="faint"><img src="${icon("#1f6b56")}" width="18"> Phone 505-555-01${10 + i} &nbsp; <img src="${icon("#25689f")}" width="18"> Email ${h.split(" ")[0].toLowerCase()}@example.gov</p>
    <p class="break"></p>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
   body{font:11pt/1.5 Arial,sans-serif;color:#222} h1{font:700 15pt Arial,sans-serif;margin:16pt 0 6pt;color:#14493d}
   table{border-collapse:collapse;width:100%} .layout td{vertical-align:top;padding:0 10pt 8pt 0} .l{width:34%}
   .data td{border:1px solid #bbb;padding:4pt 6pt;font-size:10pt} .faint{color:#9a9a9a;font-size:9pt} .break{break-after:page;margin:0}
   a{color:#6c8ebf}
  </style></head><body>
  <h1>Your guide to city services</h1><p class="faint">Updated 2025. This guide is for new residents.</p>
  ${secs}</body></html>`;
}

async function badTagsGuide(browser: Browser): Promise<Uint8Array> {
  const raw = await htmlToPdf(browser, guideHtml(), true);
  const doc = await PDFDocument.load(raw);
  // Real exports often lose these. Remove the ones Chromium set so the file is tagged but incomplete.
  const info = doc.context.lookup(doc.context.trailerInfo.Info, PDFDict);
  info?.delete(PDFName.of("Title"));
  doc.catalog.delete(PDFName.of("Lang"));
  doc.catalog.delete(PDFName.of("Metadata"));
  return doc.save();
}

/* ---------------------------------------------------------------- run */

const browser = await chromium.launch();
const files: [string, Uint8Array][] = [
  ["01-permit-application-form.pdf", await permitForm()],
  ["02-budget-report-tagged.pdf", await htmlToPdf(browser, budgetHtml(), true)],
  ["03-council-minutes-scan.pdf", await scannedMinutes(browser)],
  ["04-service-guide-bad-tags.pdf", await badTagsGuide(browser)],
];
await browser.close();
await mkdir(OUT, { recursive: true });

for (const [name, bytes] of files) {
  await writeFile(OUT + name, bytes);
  const a = await analyzePdf(bytes);
  console.log(
    `${name.padEnd(34)} ${String(Math.round(bytes.length / 1024)).padStart(5)} KB  pages=${a.pages}  hint=${triage(a)}  tagged=${a.tagged}  title=${JSON.stringify(a.title)}  lang=${JSON.stringify(a.lang)}  text=${a.hasText}`,
  );
  if (a.structure) console.log(`${" ".repeat(34)} headings=${a.structure.headings.slice(0, 5).join(",")}  tables=${a.structure.tables} headerCells=${a.structure.headerCells}  figures=${a.structure.figures} withAlt=${a.structure.figuresWithAlt}`);
}

await writeFile(
  OUT + "index.html",
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>PDF test files</title></head><body><main><h1>PDF test files</h1>
<p>Serve this folder and scan this page to see the scanner's PDF checks on four different kinds of file.</p><ul>
${files.map(([n]) => `<li><a href="${n}">${n}</a></li>`).join("\n")}
</ul></main></body></html>\n`,
);
