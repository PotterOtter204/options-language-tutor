# Standardized Learner Progress & Automated Self-Improvement Plan

Companion design doc to `language_tutor_architecture_handoff.md`. Outlines a standardized, difficulty-calibrated measurement system built on held-out cross-unit transfer assessments, and the closed-loop architecture for automatically optimizing both **sequencing** and **content** over time.

---

## 1. Core Thesis & Guardrails

### North Star Metric
Optimize for **real spoken transfer in unseen situations**, not in-loop proxies (drill accuracy, streaks, lesson completions, time-on-app):

$$\text{Objective} = \mathbb{E}\left[\frac{\Delta \theta_{\text{held-out}}}{\text{active study hours}}\right] \quad \text{(Intent-to-Treat over all enrolled learners)}$$

- **Why held-out cross-unit situations:** Prevents Goodharting ("teaching to the test"). Directly measures transfer-appropriate processing (TAP) across units (`cafe`, `restaurant`, future scenes).
- **Why mixed difficulty levels:** Avoids sparse reward early in a learner's journey while still measuring genuine unseen transfer from Week 1 onward.
- **Why Intent-to-Treat (ITT) + retention guardrails:** Prevents **survivorship/attrition bias**, where an overly hard variant makes struggling learners quit and artificially inflates conditional scores among remaining strong learners. Dropouts receive $\Delta \theta = 0$ (or last-observed $\theta$), paired with hard guardrails on Day-7/Day-30 retention, mid-session abandons, and stuck-ladder rung 3–4 frequency.
- **Lexical coverage vs. situational novelty:** Held-out probes must test *unseen contexts, interlocutor phrasings, and cross-unit recombinations* of **taught `M:` / `F:` nodes** (100% lexically covered by Units $1\dots K$, verified programmatically), never arbitrary untaught vocabulary.

---

## 2. Standardized Node Difficulty (Two-Layer Empirical Bayes Model)

Currently `ChunkMeta` (`HablaApp/Habla/Local/Pacing.swift`) uses a 1–5 integer `complexity` derived from word count + slot presence, and `Pacing.swift` uses hardcoded tier multipliers (`[1.5, 1.0, 0.6, 0.3, 0.1]`), `join = 0.5`, and task factors (`0.6 / 1.0 / 1.2 / 1.4`).

Rather than trying to hand-calibrate difficulty perfectly across every node type, enforce internal consistency on a **shared continuous logit scale** via Item Response Theory (IRT / LLTM):

### Layer 1: Structural Prior Difficulty ($b_{\text{prior}}$)
Computed automatically at content build time (`scene_gen/recut_chunks.py`) with **separate priors for comprehension (`c`) and production (`p`)**, from node-type-aware features $\phi(i)$:

- **`filler`** (singular nouns, quantities, modifiers): syllable count, phonological complexity, L1 cognate distance, gender/number irregularity, frequency.
- **`phrase`** (fixed multi-word chunks): word/syllable count, syntactic/idiomatic transparency, frequency.
- **`frame`** (templated phrases with `{SLOT}`): fixed-text features + slot arity + **slot-binding load** (gender/number agreement, contractions like `de+el → del`, verb conjugation, clitic movement).
- **Future node types** (e.g. `connector`, `negation`, `tense_shift`, `grammar_transform`): added as new `kind` values with corresponding feature columns in $\phi(i)$ without redesigning the scale.

### Layer 2: Empirical Calibrated Difficulty ($b_{\text{emp}}$)
Continuously estimated offline from real learner attempts via an IRT/Rasch model (learner ability $\theta_u$, node/item difficulty $b_i$), blended with the prior via Empirical Bayes shrinkage:

$$b_i = \frac{N_i \cdot b_{\text{emp}, i} + \kappa \cdot b_{\text{prior}, i}}{N_i + \kappa}$$

- **Self-consistent priors for new units/languages:** Periodically refit the prior regression $b_{\text{prior}} = w^\top \phi(i)$ against calibrated $b_{\text{emp}}$ values across all observed nodes so newly generated scenes start on the same empirical scale.
- **Calibrated `Pacing.swift` load model:** Fit an additive logistic model (LLTM) predicting pass probability from component node difficulties, tier multipliers, join cost, and task factor:
  $$\text{logit}\, P(\text{pass}) = \theta_u - \left(\sum_k \beta_{\text{tier}(k)} b_k + \beta_{\text{join}}(m - 1) + \beta_{\text{task}} + \beta_{\text{novel\_combo}}\right)$$
  This puts `load` and `budget_p` / `budget_c` directly in calibrated logits of success probability.

---

## 3. Static Held-Out Assessment Bank ("Transfer Probes")

Maintain an immutable, version-hashed bank (`eval_bank_v1.json`) spanning four mixed difficulty levels across multiple units:

| Level | Probe Type | What It Measures | Delivery Cadence |
| :--- | :--- | :--- | :--- |
| **L1** | **Unseen Recombination** | Frame from Unit $A$ + filler from Unit $B$ (or unseen speaker/dialect clip) never paired in drills or slot variants | 1–2 lightweight "Wildcard" probes every few sessions |
| **L2** | **Unseen Situational Reply** | Novel single-turn NPC prompt (e.g., bakery, hotel desk) answerable with taught `M:` / `F:` nodes | Interleaved after early lessons |
| **L3** | **Cross-Unit Mini-Situation** | 2–3 turn constrained interaction combining intents from 2+ units | End-of-unit milestones |
| **L4** | **Held-Out Transfer Scene** | Full novel roleplay scenario (e.g., Market Stall, Train Kiosk) covered 100% by Units $1\dots K$ nodes + complication | Multi-unit checkpoints |

### Partial-Credit Scoring (Graded Response Model / Ordinal IRT)
Avoid collapsing rich spoken telemetry into binary pass/fail. Use existing Jev + VAD + stuck-ladder outputs to score every probe on a 0–3 ordinal scale (roughly 2× statistical efficiency over binary):
- **`0`**: Meaning fail (Jev `noul`) or stuck-ladder rung 3–4 rescue
- **`1`**: Meaning pass with broken grammar (`score = 0`), replay/hint used, or slow onset latency (`> 3.0s`)
- **`2`**: Clean pass (`score >= 1`, unaided)
- **`3`**: Clean + automatic (`score = 2`, onset `< 2.0s`)

Fit a **Graded Response Model (GRM)** to estimate overall latent ability $\hat{\theta}(t)$ as well as sub-scores ($\theta_{\text{comp}}, \theta_{\text{prod}}, \theta_{\text{auto}}$).

### Matrix Sampling & Holdout Firewall
- **Prevent probe memorization:** Never repeat the same probe to the same learner within a long window (e.g., 90+ days). Assign parallel subsets across checkpoints; IRT item linking across overlapping learner cohorts keeps all $\hat{\theta}(t)$ estimates on one common scale.
- **CI Leakage Lint (`recut_chunks.py` / `pipeline_v4.py`):** Hard build failure if any training drill, slot variant, or training roleplay duplicates a held-out prompt surface string or scenario, OR if a held-out probe references any `M:`/`F:` node outside the target unit coverage set.
- **No back-channel teaching to the test:** Held-out probe failures must never schedule post-scene micro-drills or feed prompt text into LLM content-mutation loops.
- **Meta-Holdout (20%):** Keep 20% of the held-out bank completely invisible to automated optimizers and audit it periodically to catch overfitting to the 80% optimization reward bank.

---

## 4. Automated Self-Improvement Architecture (3 Separate Loops)

Separate **calibration**, **sequencing**, and **content** rather than throwing end-to-end RL at everything at once:

```text
Real Learner Telemetry (propensities + state + graded outcomes + held-out θ)
   │
   ├──► Loop 0 (Offline, Continuous, Zero-Risk Calibration)
   │      Refit IRT difficulties (b_i), FSRS-6 weights, and Pacing.swift load weights
   │
   ├──► Loop 1 (Sequencing — Sim2Real + Cohort Bandits)
   │      Fit Learner + Transfer + Churn World Model (upgraded pacing_sim)
   │      ──► Search Pacing.swift policy vector in simulation
   │      ──► Promote top candidates to per-learner RCTs / Thompson Sampling
   │
   └──► Loop 2 (Content — Diagnostic Funnel + Evolutionary LLM Pipeline)
          Rank largest (In-Drill Mastery − Held-Out Transfer) bottlenecks
          ──► Generate targeted content variants via scene_gen + Jev CI lint
          ──► Run counterbalanced / unit-level experiments ──► Keep winners
```

### Loop 0: Telemetry, Calibration & Variance Reduction
- **Immutable event stream:** Log `policy_version`, `content_version`, learner state snapshot (`S, D, R`, `ChunkTier`, `budget_p/c`, session turn), full graded outcomes (`M:`/`F:` verdicts, grammar score, `onset_ms`, stuck-ladder rung, retry/misheard flag, abandon), held-out probe results, and **selection propensities** wherever light exploration is active (enabling Off-Policy Evaluation).
- **Zero-risk calibration:** Periodically refit `FSRS6_W` (`app/srs.py` / `SRS.swift`), empirical node difficulties $b_i$, and `Pacing.swift` load weights directly from logs.
- **CUPED variance reduction:** Give new learners a brief (~60s) baseline placement probe (or use early session learning velocity) as a pre-experiment covariate $\theta_0$. Regressing out $\theta_0$ cuts required experiment sample size by ~40–60%.

### Loop 1: Sequencing & Pacing Optimization (Sim2Real → Live Cohort Experiments)
- **Upgrade `HablaApp/tools/pacing_sim/main.swift`:** Replace its current 6-line synthetic memory function with a data-driven learner simulator trained on real telemetry that jointly models:
  1. In-drill pass probability and onset latency
  2. **Cross-context transfer** (how solo drills vs. slot swaps vs. replies vs. comprehension vs. roleplays lift held-out $\theta$)
  3. **Churn dynamics** (how failure streaks, load/budget overshoot, and vocal fatigue predict session abandon and dropout)
- **Search in simulation first:** Use Bayesian Optimization / CMA-ES over `Pacing.swift` policy knobs (`targetRate`, `cap`, `introsPerBatch`, `solos`, `settledStreak`, `reviewsPerLessonBatch`, `comprehensionShare`, `afterMiss`, `talkAllowance`, composite review weighting) to filter out weak policies before touching real learners.
- **Cohort-level live validation:** Assign sequencing policies **per-learner (or per-learner-unit)**—never per-turn—so long-term Day-14/Day-30 held-out $\Delta \theta$ attribution is unbiased. Start with Thompson Sampling / Bayesian Optimization across policy arms, then graduate to contextual policies (conditioned on learner speed, session length, quiet-mode usage).

### Loop 2: Content Optimization (Diagnostic Funnel + LLM Evolution)
- **Automated bottleneck ranking:** Weekly diagnostic flagging nodes/lessons with:
  - Largest **transfer gap** (high in-drill mastery vs. poor held-out transfer on probes containing those `M:`/`F:` nodes)
  - Highest **excess empirical difficulty** ($b_{\text{emp}} \gg b_{\text{prior}}$) or lapse rate
  - Persistent **automaticity stalls** (meaning passes, onset latency stays `> 2.5s`)
- **Targeted LLM mutations (`scene_gen`):** Feed bottleneck diagnostics + anonymized error patterns (never held-out probe prompts) into `pipeline_v4.py` / `recut_chunks.py` to propose 2–3 concrete variants (chunk splits, overlapping buildups, explainer rewrites, `show-before` vs. `show-after` defaults, contrasting minimal-pair slot variants).
- **Automated CI gates:** Every candidate must pass deterministic linting (`recut_chunks.py --check`), Jev grading/routing collision checks, and holdout-leakage checks before rollout.
- **Statistical power via counterbalancing:** Use **within-subject counterbalanced designs** for node/lesson-level content experiments (e.g., Treatment on Lesson 2 & Control on Lesson 3 for Cohort A; reversed for Cohort B, evaluated on L1–L2 probes covering those nodes), and between-learner RCTs for full unit rewrites evaluated on the full L1–L4 bank.
- **Persistent experiment memory:** Record hypothesis, content diff, and held-out $\Delta \theta$ outcome for every run so future LLM proposal cycles favor empirically validated pedagogical patterns.

---

## 5. Phased Implementation Roadmap

1. **Phase 1 — Measurement & Telemetry Foundation**
   - Define `eval_bank_v1.json` schema and author initial L1–L4 cross-unit probes for `cafe` + `restaurant`.
   - Add coverage + holdout-leakage linter to `scene_gen/recut_chunks.py`.
   - Add structural difficulty features to `ChunkMeta` to compute continuous $b_{\text{prior}}$ for `c` and `p`.
   - Add append-only telemetry logging (including `policy_version`, `content_version`, 0–3 graded outcomes, `onset_ms`, stuck-ladder rung, abandons) and a short baseline placement probe for CUPED.
2. **Phase 2 — Empirical Calibration & World Model**
   - Fit offline IRT/GRM calibration script for held-out probes and node $b_{\text{emp}}$.
   - Refit `FSRS6_W` and `Pacing.swift` load/tier/join weights from logged trajectories.
   - Upgrade `pacing_sim` from heuristic memory to empirically fitted learner + transfer + churn simulator.
3. **Phase 3 — Closed-Loop Self-Improvement**
   - Enable cohort-level sequencing experiments (Sim2Real candidate selection → live RCTs on ITT $\Delta \theta$/hour).
   - Enable transfer-gap diagnostics → automated `scene_gen` candidate generation → CI gate → staged content experiments.

---

## 6. Open Questions to Iron Out Before Finalizing

- [ ] **Held-out UX & learner framing:** How should L1–L4 held-out probes be presented to the learner (e.g., invisible "Wildcard" cards inside the normal feed vs. explicit "Real-World Challenge" milestones) so they feel rewarding and natural rather than like tests?
- [ ] **State isolation of held-out probes:** Should completing a held-out probe update the learner's FSRS cards / `ChunkTier` at all, or remain strictly read-only? (Pure read-only avoids contaminating scheduling across arms, while updating FSRS avoids making a learner immediately re-drill something they just proved they know.)
- [ ] **Cold-start scale & bootstrapping:** Before there are enough real learners for full IRT/GRM estimation, what is the minimum viable calibration path (e.g., synthetic priors + small pilot cohort + Elo-style online updates)?
- [ ] **Node taxonomy extensibility:** What exact node types beyond `filler`, `phrase`, and `frame` do we anticipate (e.g., verb inflection patterns, discourse markers, negation/question transforms, pragmatic repairs), and how should they be represented in `scene_gen` JSON?
- [ ] **Cross-language generalization:** Should structural difficulty priors $\phi(i)$ be parameterized by `(L1, L2)` pair (e.g., cognate/orthographic distance + morphological complexity tables) so adding French, Japanese, etc. works cleanly?
- [ ] **Partial-credit rubric thresholds:** Are the `0 / 1 / 2 / 3` boundaries (especially the `< 2.0s` / `> 3.0s` onset latency cutoffs and how ASR "misheard me" retries are handled) right across short L1 probes vs. multi-clause L4 roleplay turns?
- [ ] **Telemetry & local-first sync:** Since `HablaApp` runs locally on-device with a thin cloud grading layer, what is the exact event schema, batch upload cadence, and privacy/anonymization boundary for syncing telemetry to the offline optimization pipeline?
- [ ] **Experiment governance & safety limits:** What minimum sample size, statistical stopping rules, and automatic rollback guardrails (e.g., max allowable drop in Day-3 retention or spike in stuck-ladder rescues) should govern automated policy/content rollouts?
