/**
 * shapeObservations rewrites what a step saw for an agent to read: native
 * trees re-indented (reindentTree), OCR text and icons as one short line each
 * (compactOCR). That covers the step's observe, the debug tree of a failure,
 * and the steps if_exists and repeat ran inside it, then and else branches
 * included. A web tree is page source, so it stays as it is.
 */
export function shapeObservations(step: any): void {
  if (!isObject(step)) return;
  if (isObject(step.debug) && typeof step.debug.ui_tree === "string") {
    step.debug.ui_tree = reindentTree(step.debug.ui_tree);
  }
  const result = isObject(step.result) ? step.result : undefined;
  const native = result?.observations?.native;
  if (isObject(native)) {
    if (typeof native.ui_tree === "string") native.ui_tree = compactTreeOCR(reindentTree(native.ui_tree));
    compactOCR(native);
  }
  for (const key of ["then_results", "else_results", "body_results"]) {
    const inner = result?.[key];
    if (Array.isArray(inner)) inner.forEach(shapeObservations);
  }
}

/**
 * compactOCR turns an observation's OCR text and icons into lines of what
 * each is and where to tap it: "Team sync" @65,794 for text, search @350,822
 * for an icon, named by its nearest guess. The boxes, confidences and the other
 * guesses go; an icon with no name is left out.
 */
export function compactOCR(native: Record<string, any>): void {
  if (Array.isArray(native.ocr_elements)) {
    const lines: string[] = [];
    for (const e of native.ocr_elements) {
      if (isObject(e)) lines.push(`${JSON.stringify(typeof e.text === "string" ? e.text : "")} @${tapPoint(e)}`);
    }
    delete native.ocr_elements;
    if (lines.length > 0) native.ocr = lines.join("\n");
  }
  if (Array.isArray(native.icons)) {
    const lines: string[] = [];
    for (const i of native.icons) {
      const name = isObject(i) && Array.isArray(i.labels) ? i.labels[0]?.label : undefined;
      if (typeof name === "string" && name !== "") lines.push(`${name} @${tapPoint(i)}`);
    }
    delete native.icons;
    if (lines.length > 0) native.icons = lines.join("\n");
  }
}

/** A text or icon line the DSL appends to a tree too large to send whole: - "Team sync" [tap: 65,794] 100x30 or - open link|search [tap: 29,154] 20x20. */
const treeOCRLine = /^- (.*) \[tap: (-?\d+),(-?\d+)\] -?\d+x-?\d+$/;

/**
 * compactTreeOCR puts the OCR text and icons appended to a cut-down tree in
 * the same lines as compactOCR: "Team sync" @65,794 and open link @29,154,
 * an icon named by its nearest guess. Lines are rewritten only under the two
 * headers the DSL writes, so the tree's own lines stay as they are. An icon
 * with no name is left out, as compactOCR leaves it out.
 */
export function compactTreeOCR(tree: string): string {
  if (!tree.includes("📝 OCR text (") && !tree.includes("🔘 Icons (")) return tree;
  const out: string[] = [];
  let section = "";
  for (let line of tree.split("\n")) {
    if (line.startsWith("📝 OCR text (")) {
      section = "ocr";
      line = "OCR text:";
    } else if (line.startsWith("🔘 Icons (")) {
      section = "icons";
      line = "Icons:";
    } else if (line !== "" && !line.startsWith("- ")) {
      section = "";
    } else if (section !== "") {
      const m = treeOCRLine.exec(line);
      if (m) {
        let name = m[1];
        if (section === "icons") name = name.split("|")[0];
        if (name === "") continue;
        line = `${name} @${m[2]},${m[3]}`;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

/** A tree line's leading spaces and its "[index] ". */
const treeNode = /^( *)\[\d+\] /;

/**
 * reindentTree indents each element by its depth among the elements shown,
 * one space a level. The tree's own indent counts every level of the screen,
 * layout containers it leaves out included, so a row can sit 14 spaces in
 * under a single parent it shows. Only leading spaces change, and lines that
 * are not elements stay as they are. The parent of a line is the nearest line
 * above it with less indent, as in the tree it replaces; the text alone cannot
 * tell when a hidden container closed in between, and neither could the old
 * indent.
 */
export function reindentTree(tree: string): string {
  const lines = tree.split("\n");
  const ancestors: number[] = [];
  lines.forEach((line, i) => {
    const m = treeNode.exec(line);
    if (!m) return;
    const indent = m[1].length;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] >= indent) ancestors.pop();
    lines[i] = " ".repeat(ancestors.length) + line.slice(indent);
    ancestors.push(indent);
  });
  return lines.join("\n");
}

/** An OCR or icon element's centre as "x,y". */
function tapPoint(m: Record<string, any>): string {
  const n = (v: unknown) => (typeof v === "number" ? Math.trunc(v) : 0);
  return `${n(m.centerX)},${n(m.centerY)}`;
}

function isObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
