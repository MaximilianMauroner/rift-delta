import { Panel } from "../ui/panel.tsx";
import {
  AWAITING_EVIDENCE_HEADLINE,
  DEFAULT_NON_CAUSAL_DISCLAIMER,
  type AwaitingEvidenceState,
  type BuildEvidenceArtifact,
  type EpistemicTrustFlag,
  type MethodBadge,
  type SurvivalScalingPoint,
} from "../../domains/dps/evidence-contract.ts";

const METHOD_BADGE_LABELS: Record<MethodBadge, string> = {
  "observed-association": "Observed Association",
  "overlap-weighted-ato": "Overlap-Weighted ATO",
  "patch-shock-validated": "Patch-Shock Validated",
  "mechanistic-simulation": "Mechanistic Simulation",
};

const STATUS_LABELS = {
  published: "Published",
  "insufficient-evidence": "Insufficient evidence",
  "failed-falsification": "Failed falsification",
} as const;

export function EpistemicEvidencePanel({
  artifact,
  awaiting = null,
}: {
  artifact: BuildEvidenceArtifact | null;
  awaiting?: AwaitingEvidenceState | null;
}) {
  if (artifact === null) return <AwaitingEvidence state={awaiting} />;
  return <PublishedEvidence artifact={artifact} />;
}

function AwaitingEvidence({ state }: { state: AwaitingEvidenceState | null }) {
  const headline = state?.headline ?? AWAITING_EVIDENCE_HEADLINE;
  const summary =
    state?.summary ?? "No published statistical outcome artifact exists yet for this build pair.";
  return (
    <Panel className="dps-panel" role="region" aria-labelledby="epistemic-evidence-title" aria-live="polite">
      <p className="context">State-adjusted outcome evidence</p>
      <h2 id="epistemic-evidence-title">{headline}</h2>
      <p className="lede">{summary}</p>
      <p>
        The live Mechanistic Simulation above is not State-Adjusted Outcome Evidence. A simulated
        damage advantage does not establish a match win-rate increase.
      </p>
      <p className="note">
        {state
          ? `${state.candidateName} versus ${state.baselineName} on patch ${state.patch}. `
          : ""}
        No published statistical outcome artifact exists yet for this build pair.
      </p>
      <p className="note">{DEFAULT_NON_CAUSAL_DISCLAIMER}</p>
    </Panel>
  );
}

function PublishedEvidence({ artifact }: { artifact: BuildEvidenceArtifact }) {
  const { estimate, targetPopulation, survivalScaling, provenance } = artifact;
  return (
    <Panel className="dps-panel" role="region" aria-labelledby="epistemic-evidence-title">
      <p className="context">State-adjusted outcome evidence</p>
      <h2 id="epistemic-evidence-title">
        {artifact.fork.candidateName} vs {artifact.fork.defaultCoreName}
      </h2>
      <div className="kpis">
        <span className="pill">{METHOD_BADGE_LABELS[artifact.methodBadge]}</span>
        {artifact.hindsight && <span className="pill">Hindsight</span>}
        <span className="pill">{STATUS_LABELS[artifact.status]}</span>
      </div>

      <h3>Pairwise delta and 95% uncertainty band</h3>
      {estimate.uncertaintyAvailable && estimate.ci95 ? (
        <>
          <p>
            <strong>{formatSignedPercent(estimate.deltaWinProb)}</strong>
            {` 95% CI [${formatSignedPercent(estimate.ci95[0])}, ${formatSignedPercent(estimate.ci95[1])}]`}
          </p>
          <IntervalBar estimate={estimate.deltaWinProb} ci95={estimate.ci95} />
        </>
      ) : (
        <p className="warn">Uncertainty unavailable</p>
      )}

      <h3>Target population and exclusions</h3>
      <p className="lede">{targetPopulation.description}</p>
      <div className="kpis">
        <span>
          n_raw <strong>{formatCount(targetPopulation.nRaw)}</strong>
        </span>
        <span>
          n_eligible <strong>{formatCount(targetPopulation.nEligible)}</strong>
        </span>
        <span>
          n_eff treated <strong>{formatCount(targetPopulation.nEffTreated)}</strong> / control{" "}
          <strong>{formatCount(targetPopulation.nEffControl)}</strong>
        </span>
        <span>
          max |SMD|{" "}
          <strong>
            {targetPopulation.maxAbsWeightedSmd === null
              ? "unavailable"
              : targetPopulation.maxAbsWeightedSmd.toFixed(3)}
          </strong>
        </span>
        <span>
          Balance <strong>{targetPopulation.balancePassed ? "passed" : "failed"}</strong>
        </span>
      </div>
      <p className="note">Dominant overlap context: {targetPopulation.dominantContext}</p>
      <details>
        <summary>Exclusion breakdown</summary>
        {Object.keys(targetPopulation.exclusionCounts).length === 0 ? (
          <p className="note">No exclusions recorded.</p>
        ) : (
          Object.entries(targetPopulation.exclusionCounts).map(([reason, count]) => (
            <div className="bar-row" key={reason}>
              <span>{reason}</span>
              <span className="num">{formatCount(count)}</span>
            </div>
          ))
        )}
      </details>

      <h3>Trust and confounder alerts</h3>
      {artifact.trustFlags.length === 0 ? (
        <p className="note">No active trust flags.</p>
      ) : (
        artifact.trustFlags.map((flag) => <TrustFlagRow key={flag.code} flag={flag} />)
      )}
      <p className="note">{artifact.nonCausalDisclaimer}</p>

      {survivalScaling && (
        <>
          <h3>Survival-contextualized gold-parity scaling</h3>
          <p className="note">
            Survival-contextualized (conditioned on games reaching minute t). Gold-parity band{" "}
            {formatCount(survivalScaling.parityGoldBand)}.
          </p>
          <table className="diff">
            <caption className="sr-only">
              Survival-contextualized (conditioned on games reaching minute t)
            </caption>
            <thead>
              <tr>
                <th scope="col">Minute</th>
                <th scope="col" className="num">
                  Parity win%
                </th>
                <th scope="col" className="num">
                  95% CI
                </th>
                <th scope="col" className="num">
                  Games reaching minute
                </th>
                <th scope="col" className="num">
                  Games in parity band
                </th>
                <th scope="col" className="num">
                  Empirical game-end hazard
                </th>
              </tr>
            </thead>
            <tbody>
              {survivalScaling.points.map((point) => (
                <SurvivalRow key={point.minute} point={point} />
              ))}
            </tbody>
          </table>
        </>
      )}

      <details>
        <summary>Provenance and falsification</summary>
        <div className="prov">
          <span>Patch {provenance.patch}</span>
          <span>Sampling regime {provenance.samplingRegime}</span>
          <span>Model config {provenance.modelConfigHash}</span>
          <span>Extractor {provenance.extractorVersion}</span>
          <span>Dataset schema {provenance.datasetSchemaVersion}</span>
          <span>Evaluated {provenance.evaluatedAt}</span>
          {provenance.artifactSha256 && <span>Artifact {provenance.artifactSha256}</span>}
        </div>
        {artifact.falsification.map((gate) => (
          <p key={gate.name} className={gate.status === "failed" ? "warn" : "note"}>
            {gate.name}: {gate.status}. {gate.detail}
          </p>
        ))}
      </details>
    </Panel>
  );
}

function TrustFlagRow({ flag }: { flag: EpistemicTrustFlag }) {
  const metric =
    flag.metricValue !== undefined && flag.metricValue !== null
      ? ` Metric ${flag.metricValue}`
      : "";
  const threshold =
    flag.threshold !== undefined && flag.threshold !== null ? ` vs threshold ${flag.threshold}` : "";
  return (
    <p className={flag.severity === "blocker" ? "warn" : "note"}>
      <strong>{flag.severity === "blocker" ? "Blocker" : "Warning"}</strong> {flag.code}: {flag.message}
      {metric}
      {threshold}
    </p>
  );
}

function SurvivalRow({ point }: { point: SurvivalScalingPoint }) {
  return (
    <tr>
      <th scope="row">{point.minute}</th>
      <td className="num">{formatAbsolutePercent(point.parityWinProb)}</td>
      <td className="num">
        {point.ci95
          ? `${formatAbsolutePercent(point.ci95[0])} to ${formatAbsolutePercent(point.ci95[1])}`
          : "unavailable"}
      </td>
      <td className="num">{formatCount(point.gamesReachingMinute)}</td>
      <td className="num">{formatCount(point.gamesInParityBand)}</td>
      <td className="num">{point.empiricalEndHazard.toFixed(3)}</td>
    </tr>
  );
}

function IntervalBar({
  estimate,
  ci95,
}: {
  estimate: number | null;
  ci95: [number, number];
}) {
  const span = Math.max(0.05, Math.abs(estimate ?? 0), Math.abs(ci95[0]), Math.abs(ci95[1]));
  const toPct = (value: number) => ((value + span) / (2 * span)) * 100;
  const left = toPct(ci95[0]);
  const right = toPct(ci95[1]);
  const zero = toPct(0);
  const mid = estimate === null ? null : toPct(estimate);
  const label = `95% interval ${formatSignedPercent(ci95[0])} to ${formatSignedPercent(ci95[1])}${
    estimate === null ? "" : `, estimate ${formatSignedPercent(estimate)}`
  }, centered at 0%`;
  return (
    <div className="track" role="img" aria-label={label}>
      <i
        className={(estimate ?? (ci95[0] + ci95[1]) / 2) < 0 ? "neg" : undefined}
        style={{ left: `${left}%`, width: `${Math.max(right - left, 0.8)}%` }}
      />
      <span
        aria-hidden
        style={{
          position: "absolute",
          left: `${zero}%`,
          top: 0,
          bottom: 0,
          width: 1,
          background: "var(--text)",
        }}
      />
      {mid !== null && (
        <span
          aria-hidden
          style={{
            position: "absolute",
            left: `${mid}%`,
            top: 0,
            bottom: 0,
            width: 2,
            marginLeft: -1,
            background: "var(--text)",
          }}
        />
      )}
    </div>
  );
}

function formatSignedPercent(value: number | null): string {
  if (value === null) return "unavailable";
  const percent = value * 100;
  const body = `${Math.abs(percent).toFixed(1)}%`;
  if (percent > 0) return `+${body}`;
  if (percent < 0) return `-${body}`;
  return `0.0%`;
}

function formatAbsolutePercent(value: number | null): string {
  if (value === null) return "unavailable";
  return `${(value * 100).toFixed(1)}%`;
}

function formatCount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
