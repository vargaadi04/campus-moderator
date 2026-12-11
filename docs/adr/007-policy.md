# ADR 007 · Threshold policy

**Context.** Category scores are useful even when different applications choose different decision thresholds.

**Alternatives.** A single cutoff provides no triage. Softmax would force independent categories to compete. A learned calibrated policy needs more representative labels and outcomes.

**Decision.** Apply configurable inclusive review and block thresholds to each sigmoid score and take the most restrictive decision. Store a policy version on successful outcomes.

**Tradeoffs and consequences.** A simple policy is easy to inspect and tune. It cannot infer intent or guarantee calibration. Report label metrics by split and require human judgement for consequential use.
