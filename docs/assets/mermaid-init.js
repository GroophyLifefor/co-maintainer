// Docs diagrams: Mermaid source drawn on the page with the design system's tokens. Colors and fonts are read from
// the CSS variables, so a token change reaches the diagram. Each SVG fits its figure's width.
(function () {
  function normalizeDiagrams() {
    document.querySelectorAll(".dc-mermaid svg").forEach(function (svg) {
      svg.removeAttribute("height");
      svg.style.width = "100%";
      svg.style.height = "auto";
      svg.style.maxWidth = "100%";
      svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    });
  }

  function boot() {
    if (typeof mermaid === "undefined") return;
    var css = getComputedStyle(document.documentElement);
    var token = function (name) {
      return css.getPropertyValue(name).trim();
    };
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      flowchart: {
        curve: "basis",
        padding: 12,
        nodeSpacing: 32,
        rankSpacing: 40,
        htmlLabels: true,
      },
      themeVariables: {
        fontFamily: token("--font-text"),
        fontSize: token("--fs-small"),
        background: token("--surface"),
        primaryColor: token("--bg"),
        primaryBorderColor: token("--line-2"),
        primaryTextColor: token("--text"),
        secondaryColor: token("--bg"),
        tertiaryColor: token("--bg"),
        lineColor: token("--text-3"),
        textColor: token("--text"),
        edgeLabelBackground: token("--surface"),
      },
    });
    mermaid
      .run({ querySelector: ".dc-mermaid .mermaid" })
      .then(normalizeDiagrams);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
