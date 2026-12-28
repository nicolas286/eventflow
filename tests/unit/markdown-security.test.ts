import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import MarkdownText from "../../src/shared/ui/components/markdowntext/MarkdownText";

function render(markdown: string) {
  return renderToStaticMarkup(createElement(MarkdownText, { markdown }));
}

describe("public Markdown", () => {
  it("drops embedded documents, forms and active styling", () => {
    const html = render('<iframe title="inert"></iframe>\n\n<form><button>Test</button></form>\n\n<b style="color:red" id="a">ok</b>');
    expect(html).not.toMatch(/<(iframe|form|button)\b| style=| id=/);
    expect(html).toContain("ok");
  });

  it("rejects links with unsupported protocols", () => {
    expect(render("[test](file:///invalid)")).not.toContain("file:");
  });

  it("retains benign formatting and constrains raw attributes and controls", () => {
    const html = render('<u>Info</u><br><a href="mailto:test@example.invalid" style="color:red">Email</a><input type="text">');
    expect(html).toContain("<u>Info</u>");
    expect(html).toContain("mailto:test@example.invalid");
    expect(html).not.toMatch(/style=|type="text"/);
    expect(html).toContain("disabled");
    expect(html).toContain('type="checkbox"');
    expect(render('<img src="data:text/plain,abc" alt="test">')).not.toContain("data:");
  });

  it("keeps titles, lists, emphasis, links and GFM tables", () => {
    const html = render("### Infos\n\n- **Billet**\n- [Aide](https://example.invalid/a)\n\n|Prix|\n|---|\n|10 €|");
    for (const part of ["<h3>Infos</h3>", "<li>", "<strong>Billet</strong>", "<table>", 'href="https://example.invalid/a"', 'rel="noopener noreferrer"']) {
      expect(html).toContain(part);
    }
  });
});
