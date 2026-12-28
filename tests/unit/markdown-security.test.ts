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

  it("keeps titles, lists, emphasis, links and GFM tables", () => {
    const html = render("### Infos\n\n- **Billet**\n- [Aide](https://example.invalid/a)\n\n|Prix|\n|---|\n|10 €|");
    for (const part of ["<h3>Infos</h3>", "<li>", "<strong>Billet</strong>", "<table>", 'href="https://example.invalid/a"', 'rel="noopener noreferrer"']) {
      expect(html).toContain(part);
    }
  });
});
