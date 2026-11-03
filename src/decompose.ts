import { PlanError } from "./types.js";

/**
 * Deterministic goal-text decomposer.
 *
 * Splits a mission goal into an ordered list of step titles using explicit
 * sequencing connectors. No model calls, no randomness: the same goal text
 * always produces the same steps.
 */

const CONNECTORS: readonly string[] = [
  "and then",
  "after that",
  "then",
  ";",
  "\n",
];

const MIN_STEP_LENGTH = 1;
export const MAX_STEPS = 12;

export function decomposeGoal(goal: string, maxSteps: number = MAX_STEPS): string[] {
  const trimmed = goal.trim();
  if (trimmed.length === 0) {
    throw new PlanError("empty-goal", "goal text is empty");
  }
  let segments: string[] = [trimmed];
  for (const connector of CONNECTORS) {
    const next: string[] = [];
    for (const segment of segments) {
      for (const part of segment.split(connector)) {
        next.push(part);
      }
    }
    segments = next;
  }
  const steps: string[] = [];
  for (const raw of segments) {
    const step = raw.trim().replace(/^[-*•\d.)\s]+/, "").trim();
    if (step.length < MIN_STEP_LENGTH) continue;
    if (steps[steps.length - 1] === step) continue;
    steps.push(step);
    if (steps.length >= maxSteps) break;
  }
  if (steps.length === 0) {
    steps.push(trimmed.length >= MIN_STEP_LENGTH ? trimmed : "complete the mission");
  }
  return steps;
}
