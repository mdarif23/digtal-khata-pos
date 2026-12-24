const assert = require("node:assert/strict");

// Scan rendered controls, including the current expanded state. Only report
// selectors and rule IDs. Never put rendered credentials in the test log.
module.exports = async function audit(page, label, selector = "#root") {
  if (!(await page.evaluate(() => Boolean(window.axe)))) {
    await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
  }
  const result = await page.evaluate(async (root) => {
    const { violations, incomplete } = await window.axe.run(document.querySelector(root), {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
      resultTypes: ["violations", "incomplete"],
    });
    return {
      failures: violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
      review: incomplete.map((v) => [
        v.id,
        v.nodes.slice(0, 4).map((n) => [n.target, n.any.map((a) => a.message)]),
      ]),
    };
  }, selector);
  console.log(label, JSON.stringify(result));
  assert.equal(result.failures.length, 0, label + " automated accessibility checks");
};
