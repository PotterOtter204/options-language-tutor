# Habla — mockup brief (shared by all art directions)

Habla is a voice-first Spanish tutor that will ship as a native iPhone + Mac app. You are making
**static visual mockups** of its key screens in ONE assigned art direction, so the owner can pick an
aesthetic. This is a design exercise, not the app: no backend, no real audio, fake data only.

## What the product is

The learner opens the app and gets a **feed of short practice activities**, one after another, all
answered by speaking. That feed is the centre of the product; everything else hangs off it.
Activities in the feed:

- **New phrase** ("say it"): the phrase is shown and spoken; the learner just repeats it. If the
  recogniser hears it, that's a pass. e.g. `Quisiera un café con leche` — "I'd like a coffee with milk".
- **Recall**: an English cue, the learner says the Spanish from memory. e.g. cue "Ask for a large tea"
  → `Un té grande, por favor`. Result is right / close / missed; a miss shows the model line and the
  card quietly comes back a couple of cards later.
- **Listen**: a character says a line in Spanish, the learner says what it means in English.
- **Role-play**: a short conversation with an animated character (a barista, a street vendor, a
  stranger giving directions) with 2-3 goals to hit ("Greet", "Order a drink", "Ask the price").

While the learner speaks, a **live transcript** appears; after a short pause it settles to what will
be submitted. There is a mic button and a small reset ("say it again") button. That is the whole
input surface.

Scenes (the learner picks what the feed draws from): Café, Directions, Market, Restaurant, Hotel,
Meeting people, Transport. Each has a character and a count of phrases known / total.

## Hard design principle

**Keep the screen as clear as possible. Nothing on screen that is not directly about the learning.**
No streak flames, XP, leaderboards, mascots nagging, marketing copy, tooltips, or explanatory text.
Few words, large type, generous space. Voice-first: the mic is the primary control.

## Screens to mock (all required)

iPhone (390 × 844 frames):
1. **Feed — home.** The feed as the learner meets it: the current activity prominent, what's coming
   next visible/implied. This is the hero screen; make your strongest statement here.
2. **New phrase card** mid-utterance: phrase, translation, live transcript, mic active.
3. **Recall card — result state**: one right, one missed (two frames or one each), showing the model
   line on a miss.
4. **Character practice**: the animated character takes up most of the screen; one caption line
   (what they said); mic dock. No transcript history.
5. **Role-play**: full-screen character in their setting, goal chips (one done, two open), the help
   ladder as minimal controls: `Slower · Show text · Hint · Say it with me`.
6. **Scene picker.**
7. **Progress**: phrases known, due today, memory strength over time or per scene, a per-scene
   breakdown. Calm and informative, not gamified.

Mac (one or two ~1200 × 760 window frames):
8. **Feed + character on Mac**: how the same idea uses a wide window (e.g. character stage beside
   the feed, sidebar for scenes). Make it feel like a real Mac app, not a stretched phone.

Optional if it helps sell the direction: settings sheet, empty/"all done for today" state, app icon.

## The character

The real app renders an animated talking head (bust framing, lip-synced). In the mockup, **draw your
own character(s) in your art direction's style** with inline SVG/CSS — this is your proposal for how
characters should look in this aesthetic. Give them a little life with CSS animation (blink,
breathing, a mouth cycle). They must be genuinely well drawn; a circle with two dots is not enough.

## Deliverable

- One self-contained file: `mockups/<your-slug>/index.html` (inline CSS, inline SVG, minimal inline
  JS if any). Web fonts from Google Fonts are allowed with sensible fallbacks; no other network
  assets, no frameworks, no build step.
- The page is a **presentation board**: a short header with the direction's name and a 1-2 sentence
  statement of the idea, a small palette + type specimen strip, then the device frames laid out in a
  wrapping grid, each with a small label beneath. Phones rendered at real size (390 × 844 CSS px) in
  a simple device bezel; Mac windows with a title bar and traffic lights.
- The board's own chrome (page background, labels) should stay neutral and quiet so the mockups
  carry the aesthetic.
- Use real-looking content from the examples above; Spanish must be correct (accents, ¿ ¡).
- Commit fully to your direction. The point of this exercise is divergence: do not hedge toward a
  generic "clean app" look. Colour, type, shape language, motion, character style, iconography and
  the feed metaphor itself should all follow from the direction.

## Checking your work

Do NOT use the in-app browser pane or Claude in Chrome (other agents are working in parallel). Render
headlessly and look at the result with the Read tool:

    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
      --window-size=1500,4200 --screenshot=<scratch>/shot.png "file://<abs path to index.html>"

(Write screenshots to a scratch dir under /private/tmp, not into the project.) Iterate until there is
no overlapping/clipped text, nothing overflowing its frame, and every required screen is present.
Only write inside `mockups/<your-slug>/`. Do not touch anything else in the project.

## Report back

In a few lines: the path, the core idea, fonts + palette used, and anything you could not get right.
