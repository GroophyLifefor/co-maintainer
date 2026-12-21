// Docs diagrams: the same Mermaid source as the old docs page, rendered with the design system's tokens (colors and
// fonts are read from the CSS variables, so a token change reaches the diagram). The SVG fits its figure's width.
(function () {
  if (typeof mermaid === "undefined") return;
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    flowchart: { curve: "basis", padding: 12, nodeSpacing: 32, rankSpacing: 40, htmlLabels: true },
    themeVariables: {
      fontFamily: v("--font-text"),
      fontSize: v("--fs-small"),
      background: v("--surface"),
      primaryColor: v("--bg"),
      primaryBorderColor: v("--line-2"),
      primaryTextColor: v("--text"),
      secondaryColor: v("--bg"),
      tertiaryColor: v("--bg"),
      lineColor: v("--text-3"),
      textColor: v("--text"),
      edgeLabelBackground: v("--surface"),
    },
  });
  mermaid.run({ querySelector: ".dc-mermaid .mermaid" }).then(() => {
    document.querySelectorAll(".dc-mermaid svg").forEach((svg) => {
      svg.removeAttribute("height");
      svg.style.width = "100%";
      svg.style.height = "auto";
      svg.style.maxWidth = "100%";
      svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    });
  });
})();
