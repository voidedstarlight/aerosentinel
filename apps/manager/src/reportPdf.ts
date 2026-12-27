import PDFDocument from "pdfkit";
import { Finding, Reference, Report, model, promptVersion } from "./assessment";
import type { Incident } from "./reports";

export function renderReport(
  incident: Incident,
  r: Report,
  media: string[],
  zone: string,
  generated: string,
) {
  const doc = new PDFDocument({
    size: "LETTER",
    margins: { top: 64, bottom: 60, left: 48, right: 48 },
    bufferPages: true,
    info: { Title: "AeroSentinel | Incident #" + incident.id },
  });
  const chunks: Buffer[] = [];
  const bytes = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
  });
  const ink = "#142d44",
    teal = "#036b70",
    muted = "#486276";
  const room = (height: number) => {
    if (doc.y + height > 732) doc.addPage();
  };
  function line(value: string, size = 10, color = ink, bold = false) {
    doc
      .font(bold ? "Helvetica-Bold" : "Helvetica")
      .fontSize(size)
      .fillColor(color);
    const options = { lineGap: 2, width: 516 };
    const height = doc.heightOfString(value, options);
    if (height < 230) room(height);
    doc.text(value, 48, doc.y, options);
    doc.y += 4;
  }
  function heading(value: string, color = teal) {
    room(65);
    doc.y += 9;
    line(value, 13, color, true);
  }
  const label = (s: string) => s.replaceAll("_", " ");
  const refs = (items: Reference[]) =>
    items
      .map(
        (x) =>
          x.evidence_id +
          (x.start_offset_seconds === null
            ? ""
            : ` [${x.start_offset_seconds}–${x.end_offset_seconds} s]`),
      )
      .join(", ");
  function finding(f: Finding, extra = "", prefix = "") {
    line(
      prefix +
        f.statement +
        " " +
        extra +
        "  (" +
        f.basis +
        " · " +
        refs(f.evidence) +
        ")",
    );
  }
  function list(items: string[], empty = "None reported.") {
    if (!items.length) line(empty, 10, muted);
    items.forEach((x) => line(x));
  }
  const a = r.assessment,
    k = r.key_findings,
    o = incident.observation;
  line(
    "Incident #" +
      incident.id +
      "   /   " +
      incident.status.toUpperCase() +
      "   /   " +
      r.classification,
    10,
    teal,
    true,
  );
  line(a.assessment_statement, 21, ink, true);
  line(o.observed_at + "   ·   " + o.zone_id + "   ·   " + o.type, 10, muted);
  line(
    `Suggested severity: ${a.severity}     |     Event confidence: ${a.confidence.event_confidence}     |     Interpretation: ${a.confidence.interpretation_confidence}`,
    10,
    ink,
    true,
  );
  heading("Executive summary");
  line(r.executive_summary, 11);
  heading("Key findings");
  heading("Supporting evidence", "#147050");
  if (!k.supporting_evidence.length)
    line("No material supporting evidence identified.");
  k.supporting_evidence.forEach((x) => finding(x, x.relevance));
  heading("Conflicting information", "#99500b");
  if (!k.conflicting_evidence.length)
    line("No material contradictions identified in the supplied evidence.");
  k.conflicting_evidence.forEach((x) =>
    finding(
      x,
      [x.conflict, x.alternative_explanation].filter(Boolean).join(" "),
    ),
  );
  heading("Missing evidence", "#225f98");
  if (!k.missing_evidence.length)
    line("No additional material evidence requirements identified.");
  k.missing_evidence.forEach((x) =>
    line(
      `${x.priority.toUpperCase()} · ${x.description} (${label(x.availability)}) — ${x.reason_required}` +
        (x.suggested_source ? " Suggested source: " + x.suggested_source : ""),
    ),
  );
  heading("Recommended actions");
  list(
    r.recommendations.map(
      (x) =>
        label(x.priority).toUpperCase() +
        " · " +
        x.action +
        " — " +
        x.justification,
    ),
  );
  doc.addPage();
  line("Incident analysis", 19, ink, true);
  heading("Incident details");
  line(
    [
      o.type,
      incident.device_id,
      o.source_id,
      o.zone_id,
      o.rule_revision,
      incident.latitude,
      incident.longitude,
    ]
      .filter((x) => x != null)
      .join("   /   "),
  );
  line(
    Object.entries(o.data)
      .map(([k, v]) => k + " = " + JSON.stringify(v))
      .join("    "),
  );
  heading("Chronology");
  if (!r.timeline.length) line("No timeline established.");
  r.timeline.forEach((x) =>
    finding(x, "", (x.timestamp ?? "Time unknown") + " · "),
  );
  heading("Sensor and telemetry analysis");
  r.sensor_analysis.forEach((x) => finding(x));
  if (!r.sensor_analysis.length) line("No additional sensor observations.");
  heading("Visual evidence");
  for (const clip of r.media_analysis) {
    room(50);
    line(clip.asset_id, 11, ink, true);
    line(clip.overview);
    clip.observations.forEach((x) => finding(x));
    clip.limitations.forEach((x) => line("Limitation: " + x, 10, muted));
  }
  heading("Campus context");
  if (!r.contextual_analysis.length) line("No applicable context identified.");
  r.contextual_analysis.forEach((x) => finding(x, x.applicability));
  heading("Risk assessment and possible explanations");
  line(
    label(a.disposition) + " · " + a.severity + " — " + a.severity_reasoning,
  );
  line("Confidence — " + a.confidence.reasoning);
  r.potential_hazards.forEach((x) => finding(x, "", "Potential hazard: "));
  for (const x of r.possible_explanations) {
    line(x.explanation, 10, ink, true);
    line(
      "Supporting: " +
        (refs(x.supporting_evidence) || "None cited") +
        "    /    Conflicting: " +
        (refs(x.contradicting_evidence) || "None cited"),
      9,
      muted,
    );
    x.unresolved_questions.forEach((q) => line(q));
  }
  heading("Limitations and outstanding questions");
  list([...r.evidence_limitations, ...r.outstanding_questions]);
  heading("Evidence register");
  line("observation · " + o.source_id + " · " + o.observed_at);
  for (const item of incident.merged)
    line(
      [item.evidence_id, item.type, item.source_id, item.observed_at].join(
        " · ",
      ),
    );
  list(media);
  if (incident.campus_context)
    line("campus_context · Staff-provided operating context");
  for (const [id, type, time] of incident.events)
    line([id, type, time].join(" · "), 9, muted);
  for (const [id, time] of incident.comments)
    line([id, "Staff comment", time].join(" · "), 9, muted);
  heading("Report provenance and review");
  line(
    `Generated ${generated} · ${zone} · ${model} · Prompt v${promptVersion}`,
    9,
    muted,
  );
  line(
    "Pending human verification. Review original evidence before disposition.",
  );
  room(50);
  doc.y += 15;
  line(
    "Reviewer _______________________      Date ______________      Decision __________________",
    9,
    muted,
  );
  const { count } = doc.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    doc.switchToPage(i);
    doc.rect(0, 0, 612, 42).fill(ink).rect(0, 42, 612, 3).fill(teal);
    doc
      .font("Helvetica-Bold")
      .fontSize(13)
      .fillColor("white")
      .text("AeroSentinel", 48, 15, { lineBreak: false });
    doc
      .fontSize(9)
      .text("CAMPUS SECURITY     /     INCIDENT #" + incident.id, 300, 17, {
        width: 264,
        align: "right",
        lineBreak: false,
      });
    doc.page.margins.bottom = 0;
    doc.rect(48, 744, 516, 1).fill("#cfdae0");
    doc
      .font("Helvetica")
      .fontSize(9)
      .fillColor(muted)
      .text(
        "AI-generated assessment  /  Human verification required",
        48,
        755,
        { lineBreak: false },
      );
    doc.text(i + 1 + "  /  " + count, 510, 755, {
      width: 54,
      align: "right",
      lineBreak: false,
    });
  }
  doc.end();
  return bytes;
}
