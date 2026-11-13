// tools/build.py 가 생성.
module.exports = {
 "darkMode": "class",
 "content": [
  "./static/index.html",
  "./static/app.js",
  "./static/pages/*.html"
 ],
 "theme": {
  "extend": {
   "colors": {
    "outline": "rgb(var(--c-outline) / <alpha-value>)",
    "tertiary": "rgb(var(--c-tertiary) / <alpha-value>)",
    "secondary-fixed-dim": "rgb(var(--c-secondary-fixed-dim) / <alpha-value>)",
    "tertiary-fixed-dim": "rgb(var(--c-tertiary-fixed-dim) / <alpha-value>)",
    "surface-container-low": "rgb(var(--c-surface-container-low) / <alpha-value>)",
    "secondary": "rgb(var(--c-secondary) / <alpha-value>)",
    "surface-container-highest": "rgb(var(--c-surface-container-highest) / <alpha-value>)",
    "diff-modify-bg": "rgb(var(--c-diff-modify-bg) / <alpha-value>)",
    "secondary-fixed": "rgb(var(--c-secondary-fixed) / <alpha-value>)",
    "diff-add-bg": "rgb(var(--c-diff-add-bg) / <alpha-value>)",
    "on-background": "rgb(var(--c-on-background) / <alpha-value>)",
    "on-secondary-fixed": "rgb(var(--c-on-secondary-fixed) / <alpha-value>)",
    "on-primary-container": "rgb(var(--c-on-primary-container) / <alpha-value>)",
    "on-secondary-container": "rgb(var(--c-on-secondary-container) / <alpha-value>)",
    "surface-dim": "rgb(var(--c-surface-dim) / <alpha-value>)",
    "on-surface-variant": "rgb(var(--c-on-surface-variant) / <alpha-value>)",
    "svn-accent": "rgb(var(--c-svn-accent) / <alpha-value>)",
    "on-tertiary-fixed": "rgb(var(--c-on-tertiary-fixed) / <alpha-value>)",
    "fg-muted": "rgb(var(--c-fg-muted) / <alpha-value>)",
    "inverse-surface": "rgb(var(--c-inverse-surface) / <alpha-value>)",
    "background": "rgb(var(--c-background) / <alpha-value>)",
    "on-secondary-fixed-variant": "rgb(var(--c-on-secondary-fixed-variant) / <alpha-value>)",
    "primary-fixed": "rgb(var(--c-primary-fixed) / <alpha-value>)",
    "primary-fixed-dim": "rgb(var(--c-primary-fixed-dim) / <alpha-value>)",
    "tertiary-container": "rgb(var(--c-tertiary-container) / <alpha-value>)",
    "on-error": "rgb(var(--c-on-error) / <alpha-value>)",
    "svn-accent-border": "rgb(var(--c-svn-accent-border) / <alpha-value>)",
    "surface-container-high": "rgb(var(--c-surface-container-high) / <alpha-value>)",
    "diff-delete-border": "rgb(var(--c-diff-delete-border) / <alpha-value>)",
    "on-surface": "rgb(var(--c-on-surface) / <alpha-value>)",
    "diff-modify-border": "rgb(var(--c-diff-modify-border) / <alpha-value>)",
    "border-muted": "rgb(var(--c-border-muted) / <alpha-value>)",
    "surface-container-lowest": "rgb(var(--c-surface-container-lowest) / <alpha-value>)",
    "surface-variant": "rgb(var(--c-surface-variant) / <alpha-value>)",
    "on-primary-fixed": "rgb(var(--c-on-primary-fixed) / <alpha-value>)",
    "tertiary-fixed": "rgb(var(--c-tertiary-fixed) / <alpha-value>)",
    "canvas-inset": "rgb(var(--c-canvas-inset) / <alpha-value>)",
    "surface-container": "rgb(var(--c-surface-container) / <alpha-value>)",
    "on-primary-fixed-variant": "rgb(var(--c-on-primary-fixed-variant) / <alpha-value>)",
    "diff-delete-text": "rgb(var(--c-diff-delete-text) / <alpha-value>)",
    "on-tertiary-fixed-variant": "rgb(var(--c-on-tertiary-fixed-variant) / <alpha-value>)",
    "surface": "rgb(var(--c-surface) / <alpha-value>)",
    "fg-default": "rgb(var(--c-fg-default) / <alpha-value>)",
    "diff-modify-text": "rgb(var(--c-diff-modify-text) / <alpha-value>)",
    "border-default": "rgb(var(--c-border-default) / <alpha-value>)",
    "diff-delete-bg": "rgb(var(--c-diff-delete-bg) / <alpha-value>)",
    "on-tertiary-container": "rgb(var(--c-on-tertiary-container) / <alpha-value>)",
    "error-container": "rgb(var(--c-error-container) / <alpha-value>)",
    "on-secondary": "rgb(var(--c-on-secondary) / <alpha-value>)",
    "surface-bright": "rgb(var(--c-surface-bright) / <alpha-value>)",
    "svn-accent-subtle": "rgb(var(--c-svn-accent-subtle) / <alpha-value>)",
    "error": "rgb(var(--c-error) / <alpha-value>)",
    "primary": "rgb(var(--c-primary) / <alpha-value>)",
    "fg-subtle": "rgb(var(--c-fg-subtle) / <alpha-value>)",
    "diff-add-text": "rgb(var(--c-diff-add-text) / <alpha-value>)",
    "on-primary": "rgb(var(--c-on-primary) / <alpha-value>)",
    "diff-add-border": "rgb(var(--c-diff-add-border) / <alpha-value>)",
    "on-tertiary": "rgb(var(--c-on-tertiary) / <alpha-value>)",
    "canvas-default": "rgb(var(--c-canvas-default) / <alpha-value>)",
    "secondary-container": "rgb(var(--c-secondary-container) / <alpha-value>)",
    "inverse-on-surface": "rgb(var(--c-inverse-on-surface) / <alpha-value>)",
    "canvas-subtle": "rgb(var(--c-canvas-subtle) / <alpha-value>)",
    "surface-tint": "rgb(var(--c-surface-tint) / <alpha-value>)",
    "outline-variant": "rgb(var(--c-outline-variant) / <alpha-value>)",
    "primary-container": "rgb(var(--c-primary-container) / <alpha-value>)",
    "inverse-primary": "rgb(var(--c-inverse-primary) / <alpha-value>)",
    "on-error-container": "rgb(var(--c-on-error-container) / <alpha-value>)",
    "git-accent-subtle": "rgb(var(--c-git-accent-subtle) / <alpha-value>)",
    "git-accent-border": "rgb(var(--c-git-accent-border) / <alpha-value>)"
   },
   "borderRadius": {
    "DEFAULT": "0.125rem",
    "lg": "0.25rem",
    "xl": "0.5rem",
    "full": "0.75rem"
   },
   "spacing": {
    "space-md": "0.5rem",
    "gutter": "0.5rem",
    "space-lg": "0.75rem",
    "space-xs": "0.125rem",
    "gutter-panel": "0.0625rem",
    "space-xl": "1rem",
    "margin": "0.5rem",
    "space-sm": "0.25rem"
   },
   "fontFamily": {
    "section-title": [
     "Geist",
     "Segoe UI",
     "Pretendard",
     "Malgun Gothic",
     "sans-serif"
    ],
    "body-default": [
     "Geist",
     "Segoe UI",
     "Pretendard",
     "Malgun Gothic",
     "sans-serif"
    ],
    "label-sm": [
     "Geist",
     "Segoe UI",
     "Pretendard",
     "Malgun Gothic",
     "sans-serif"
    ],
    "code-meta": [
     "JetBrains Mono",
     "Consolas",
     "D2Coding",
     "Malgun Gothic",
     "monospace"
    ],
    "body-compact": [
     "Geist",
     "Segoe UI",
     "Pretendard",
     "Malgun Gothic",
     "sans-serif"
    ],
    "headline-md": [
     "Geist",
     "Segoe UI",
     "Pretendard",
     "Malgun Gothic",
     "sans-serif"
    ],
    "code-body": [
     "JetBrains Mono",
     "Consolas",
     "D2Coding",
     "Malgun Gothic",
     "monospace"
    ],
    "code-compact": [
     "JetBrains Mono",
     "Consolas",
     "D2Coding",
     "Malgun Gothic",
     "monospace"
    ],
    "headline-lg": [
     "Geist",
     "Segoe UI",
     "Pretendard",
     "Malgun Gothic",
     "sans-serif"
    ],
    "headline-sm": [
     "Geist",
     "Segoe UI",
     "Pretendard",
     "Malgun Gothic",
     "sans-serif"
    ]
   },
   "fontSize": {
    "section-title": [
     "11px",
     {
      "lineHeight": "16px",
      "letterSpacing": "0.04em",
      "fontWeight": "600"
     }
    ],
    "body-default": [
     "13px",
     {
      "lineHeight": "18px",
      "fontWeight": "400"
     }
    ],
    "label-sm": [
     "11px",
     {
      "lineHeight": "14px",
      "fontWeight": "500"
     }
    ],
    "code-meta": [
     "11px",
     {
      "lineHeight": "14px",
      "fontWeight": "500"
     }
    ],
    "body-compact": [
     "12px",
     {
      "lineHeight": "16px",
      "fontWeight": "400"
     }
    ],
    "headline-md": [
     "14px",
     {
      "lineHeight": "20px",
      "fontWeight": "600"
     }
    ],
    "code-body": [
     "12px",
     {
      "lineHeight": "18px",
      "fontWeight": "400"
     }
    ],
    "code-compact": [
     "11px",
     {
      "lineHeight": "16px",
      "fontWeight": "400"
     }
    ],
    "headline-lg": [
     "16px",
     {
      "lineHeight": "24px",
      "fontWeight": "600"
     }
    ],
    "headline-sm": [
     "12px",
     {
      "lineHeight": "18px",
      "fontWeight": "600"
     }
    ]
   }
  }
 }
};
