import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { MessageView } = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

const globals = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

/** The last rule for `selector` (the light theme's own block comes after `:root, [data-theme="light"]`). */
function rule(selector) {
  const start = globals.lastIndexOf(`${selector} {`);
  assert.notEqual(start, -1, selector);
  return globals.slice(start, globals.indexOf("}", start));
}

test("Exekielx: a user bubble has no border (Claude-desktop shell)", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageView, {
        message: { role: "user", content: "Hi", timestamp: 1 },
        entryId: "entry",
        onFork: () => {},
        onEditContent: () => {},
      }),
    ),
  );

  assert.match(html, /border:none/);
  assert.doesNotMatch(html, /--user-border/);
});

test("a quote has its left rule and no fill, a table no stripes", () => {
  assert.doesNotMatch(rule(".markdown-body blockquote"), /background/);
  assert.doesNotMatch(globals, /tbody tr:nth-child\(even\)/);
});
