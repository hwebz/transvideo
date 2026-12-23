import MarkdownIt from "markdown-it";

// Summary output is untrusted text. HTML and embedded images are disabled,
// and only ordinary HTTP(S) hyperlinks are rendered as links.
const markdown = new MarkdownIt({ html: false, linkify: false, breaks: false });
markdown.validateLink = url => /^https?:\/\//i.test(url);
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index]!.attrSet("target", "_blank");
  tokens[index]!.attrSet("rel", "noopener noreferrer");
  return renderer.renderToken(tokens, index, options);
};
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index]!.content);

const rendered = new WeakMap<HTMLElement, string>();

export function renderMarkdown(element: HTMLElement, text: string): void {
  if (rendered.get(element) === text) return;
  rendered.set(element, text);
  element.innerHTML = markdown.render(text);
}

export const MARKDOWN_PREVIEW_CSS = `
  .markdown-preview { line-height:1.65; overflow-wrap:anywhere; white-space:normal; text-align:start; }
  .markdown-preview > :first-child { margin-top:0; }
  .markdown-preview > :last-child { margin-bottom:0; }
  .markdown-preview p { margin:.7em 0; }
  .markdown-preview h1, .markdown-preview h2, .markdown-preview h3, .markdown-preview h4,
  .markdown-preview h5, .markdown-preview h6 { font-weight:650; line-height:1.35; margin:1.3em 0 .5em; }
  .markdown-preview h1 { font-size:1.5em; }
  .markdown-preview h2 { font-size:1.28em; }
  .markdown-preview h3 { font-size:1.12em; }
  .markdown-preview h4, .markdown-preview h5, .markdown-preview h6 { font-size:1em; }
  .markdown-preview ul, .markdown-preview ol { margin:.6em 0; padding-inline-start:1.55em; }
  .markdown-preview li { margin:.3em 0; }
  .markdown-preview li > p { margin:.3em 0; }
  .markdown-preview strong { font-weight:650; }
  .markdown-preview a { color:var(--md-accent,#3685d5); text-decoration:underline; text-underline-offset:2px; }
  .markdown-preview blockquote { margin:.8em 0; padding:.08em .9em; border-inline-start:3px solid var(--md-line,#8885); color:var(--md-muted,inherit); }
  .markdown-preview hr { border:0; border-top:1px solid var(--md-line,#8885); margin:1.2em 0; }
  .markdown-preview code { font-family:ui-monospace,Consolas,monospace; font-size:.9em; background:var(--md-surface,#8882); padding:.15em .35em; border-radius:4px; }
  .markdown-preview pre { overflow-x:auto; max-width:100%; background:var(--md-surface,#8882); border:1px solid var(--md-line,#8885); padding:12px; border-radius:8px; white-space:pre; }
  .markdown-preview pre code { padding:0; background:none; white-space:pre; }
  .markdown-preview table { display:block; border-collapse:collapse; overflow-x:auto; max-width:100%; margin:.9em 0; }
  .markdown-preview th, .markdown-preview td { border:1px solid var(--md-line,#8885); padding:7px 10px; vertical-align:top; text-align:start; }
  .markdown-preview th { font-weight:650; background:var(--md-surface,#8882); }
`;
