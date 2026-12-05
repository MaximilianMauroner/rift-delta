import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";

vi.mock("../../../src/browser/routeRecovery.ts", () => ({
  recoverRouteLoad: vi.fn(),
}));

vi.mock("../../../src/components/ui/panel.tsx", () => ({
  Panel: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("section", props, children),
  PanelHeader: ({
    title,
    description,
    actions,
    children,
  }: {
    title?: ReactNode;
    description?: ReactNode;
    actions?: ReactNode;
    children?: ReactNode;
  }) =>
    createElement(
      "header",
      null,
      createElement("h2", null, title),
      description ? createElement("p", null, description) : null,
      actions,
      children,
    ),
  PanelBody: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("div", props, children),
}));

vi.mock("../../../src/components/ui/button.tsx", () => ({
  Button: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("button", props, children),
}));

vi.mock("../../../src/components/ui/card.tsx", () => ({
  Card: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("div", props, children),
}));

vi.mock("../../../src/components/ui/input.tsx", () => ({
  Input: (props: Record<string, unknown>) => createElement("input", props),
}));

vi.mock("../../../src/components/ui/alert.tsx", () => ({
  Alert: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement("div", props, children),
  AlertTitle: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  AlertDescription: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));

vi.mock("../../../src/components/ui/loading.tsx", () => ({
  LoadingState: ({ label }: { label?: string }) => createElement("div", null, label),
}));

vi.mock("../../../src/components/ui.tsx", () => ({
  DataState: ({ title, children }: { title?: ReactNode; children?: ReactNode }) =>
    createElement("div", null, title, children),
}));

import { BuildsRoute } from "../../../src/views/builds/BuildsRoute.tsx";
import { DEFAULT_NON_CAUSAL_DISCLAIMER } from "../../../src/domains/dps/evidence-contract.ts";

test("BuildsRoute renders EpistemicEvidencePanel in awaiting state with separation card linking to DPS lab", () => {
  const html = renderToStaticMarkup(createElement(BuildsRoute));

  expect(html).toContain("<h1>Build evidence</h1>");
  expect(html).toContain("State-adjusted SoloQ item-choice evidence, separate from pro rankings and DPS simulation.");
  expect(html).toContain("Awaiting retained match data &amp; offline training");
  expect(html).toContain("Lord Dominik&#x27;s Regards versus Infinity Edge on patch 16.23.");
  expect(html).toContain(DEFAULT_NON_CAUSAL_DISCLAIMER);
  expect(html).toContain('href="/lab"');
  expect(html).toContain("Open DPS lab");
  expect(html).toContain('aria-label="SoloQ builds"');
  expect(html).toContain('href="#builds"');
  expect(html).toContain('aria-current="page"');
});

test("DpsLab no longer imports or mounts EpistemicEvidencePanel", () => {
  const dpsLabSource = readFileSync(
    resolve(process.cwd(), "src/views/dps/DpsLab.tsx"),
    "utf8",
  );
  expect(dpsLabSource).not.toContain("EpistemicEvidencePanel");
  expect(dpsLabSource).not.toContain("createAwaitingEvidenceState");
});
