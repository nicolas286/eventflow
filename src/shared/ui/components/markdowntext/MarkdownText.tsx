import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import "./MarkdownText.css";

// Sanitize the parsed tree, including HTML embedded in Markdown.
const publicDescriptionSchema = {
  tagNames: [
    "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote",
    "ul", "ol", "li", "strong", "b", "em", "i", "u", "del", "s", "sub", "sup",
    "pre", "code", "a", "img", "table", "thead", "tbody", "tr", "th", "td",
    "input",
  ],
  attributes: {
    a: ["href", "title"],
    img: ["src", "alt", "title"],
    ol: ["start"],
    th: ["align"],
    td: ["align"],
    input: ["checked"],
  },
  required: { input: { type: "checkbox", disabled: true } },
  protocols: { href: ["http", "https", "mailto", "tel"], src: ["https"] },
  strip: ["script", "style", "iframe", "object", "embed", "svg", "math", "form"],
};

type Props = {
  markdown: string | null | undefined;
  className?: string;
};

export default function MarkdownText({ markdown, className }: Props) {
  const md = (markdown ?? "").trim();
  if (!md) return null;

  return (
    <div className={["markdownText", className].filter(Boolean).join(" ")}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, publicDescriptionSchema]]}
        components={{
          a: ({ href, title, children }) => (
            <a href={href} title={title} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {md}
      </ReactMarkdown>
    </div>
  );
}