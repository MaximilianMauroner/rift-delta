import type { Provenance, SearchConstraints } from "../../../domains/dps/contracts/index.ts";
import {
  createScenarioEditor,
  inspectScenarioDraft,
  scenarioDraft,
  scenarioEditorReducer,
  type ScenarioEditorAction,
  type ScenarioEditorState,
} from "../state/scenario-editor.ts";

const editor = Symbol("search-settings-editor");
export type SearchSettingsState = Readonly<{
  [editor]: ScenarioEditorState;
  budgetAmountText: string | null;
}>;

export type SearchSettingsAction =
  | ScenarioEditorAction
  | { type: "edit-budget-amount"; text: string }
  | { type: "edit-budget-kind"; value: SearchConstraints["budget"]["kind"] }
  | { type: "edit-slot-count"; value: number }
  | { type: "edit-boot-rule"; value: SearchConstraints["bootRule"] }
  | { type: "reset-searchConstraints" };

const manualProvenance: Provenance = {
  kind: "manual",
  sourceId: "scenario-search-settings",
  sourceHash: null,
  locator: "scenario.searchConstraints",
  capturedAt: null,
  note: "Search settings group manually edited; individual fields may retain default values.",
};

export function createSearchSettingsState(value: unknown): SearchSettingsState {
  return { [editor]: createScenarioEditor(value), budgetAmountText: null };
}

export function searchSettingsView(state: SearchSettingsState) {
  const { defaults, pendingDefaults, revision } = state[editor];
  const draft = scenarioDraft(state[editor]);
  return {
    constraints: draft.searchConstraints,
    provenance: draft.inputProvenance.searchConstraints,
    defaults: structuredClone(defaults.searchConstraints),
    defaultProvenance: structuredClone(defaults.inputProvenance.searchConstraints),
    pendingDefaults,
    revision,
  };
}

export function budgetAmountText(state: SearchSettingsState): string {
  return (
    state.budgetAmountText ?? String(scenarioDraft(state[editor]).searchConstraints.budget.amount)
  );
}

function parseAmount(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

export function budgetAmountError(state: SearchSettingsState): string | null {
  return parseAmount(budgetAmountText(state)) === null
    ? "Enter a whole number from 0 to 9007199254740991."
    : null;
}

export function searchSettingsReducer(
  state: SearchSettingsState,
  action: SearchSettingsAction,
): SearchSettingsState {
  if (action.type === "reset-searchConstraints") {
    return {
      [editor]: scenarioEditorReducer(state[editor], {
        type: "reset-field",
        field: "searchConstraints",
      }),
      budgetAmountText: null,
    };
  }

  const constraints = scenarioDraft(state[editor]).searchConstraints;
  let next: SearchConstraints;
  let text = state.budgetAmountText;
  switch (action.type) {
    case "edit-budget-amount": {
      text = action.text;
      // Preserve the last numeric value while the separate raw draft blocks serialization.
      const amount = parseAmount(text) ?? constraints.budget.amount;
      next = { ...constraints, budget: { ...constraints.budget, amount } };
      break;
    }
    case "edit-budget-kind":
      next = { ...constraints, budget: { ...constraints.budget, kind: action.value } };
      break;
    case "edit-slot-count":
      next = { ...constraints, slotCount: action.value };
      break;
    case "edit-boot-rule":
      next = { ...constraints, bootRule: action.value };
      break;
    default: {
      const scenario = scenarioEditorReducer(state[editor], action);
      if (scenario === state[editor]) return state;
      const replacesGroup =
        action.type === "reset-all" ||
        ((action.type === "reset-field" || action.type === "edit") &&
          action.field === "searchConstraints");
      return { [editor]: scenario, budgetAmountText: replacesGroup ? null : text };
    }
  }
  return {
    [editor]: scenarioEditorReducer(state[editor], {
      type: "edit",
      field: "searchConstraints",
      value: next,
      provenance: manualProvenance,
    }),
    budgetAmountText: text,
  };
}

export function inspectSearchSettings(state: SearchSettingsState) {
  const inspected = inspectScenarioDraft(state[editor]);
  const amountError = budgetAmountError(state);
  if (!amountError) return inspected;
  return {
    status: "invalid" as const,
    issues: [
      { path: "searchConstraints.budget.amount", message: amountError },
      ...(inspected.status === "invalid" ? inspected.issues : []),
    ],
  };
}

export function serializeSearchSettings(state: SearchSettingsState) {
  const inspected = inspectSearchSettings(state);
  if (inspected.status === "invalid") return inspected;
  return { status: "contract-valid" as const, json: JSON.stringify(inspected.scenario) };
}
