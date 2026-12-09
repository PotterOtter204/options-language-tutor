# Habla / Papel — character study brief (shared by all three directions)

Habla is a voice-first Spanish tutor (iPhone + Mac). The owner has chosen the **Papel** aesthetic:
a printed phrasebook — warm paper `#F2EADA`, ink `#1C1A17`, vermilion `#E4472B`, teal `#1D6A6E`,
their overprint, paper grain; Fraunces for Spanish, IBM Plex Mono for the little UI there is.
**Read `/Users/alexanderpotter/Documents/options_language_tutor/mockups/papel/index.html` first**
(render it headlessly and look at it) so you know the world your character lives in.

The owner's feedback on the current Papel characters (flat riso portraits with a blink and a
stepped mouth): **"the character design needs some work. I'd like it to feel 3D-ish and have more
detailed animation."** Your job is ONE proposal for better characters, in your assigned direction.
It must still clearly belong on the Papel page: same palette, print/paper materiality, nothing glossy
or plasticky, no generic Memoji look.

## What the character does in the app

It is a conversational partner seen as a bust (head and shoulders), filling most of a phone screen,
in its setting (Marta the barista at her café counter; Julio the market vendor at his stall). It
speaks Spanish lines with lip-sync, listens while the learner talks, and reacts to the result.

## Required

Two characters: **Marta** (barista, hair in a bun, apron) and **Julio** (market vendor, cap,
moustache). Same rig, different design. Each needs volume: a sense of a head as a solid form that
turns, light that falls across it, parts that overlap and occlude. How you get there is your
direction's call.

Animation, all of it genuinely implemented and running in the page:
- **Idle**: breathing, natural irregular blinks, small eye saccades, slight head drift/weight shift.
- **Listening**: attentive lean/tilt, gaze on the learner, occasional nod, brows lift.
- **Talking**: real mouth shapes, not open/close. At least these visemes: rest, closed (M/B/P),
  A, E, I, O, U, F/V, L/D/T-ish — sequenced from the actual text of a line
  (e.g. `¿Qué te pongo?`, `¿Para aquí o para llevar?`, `Son dos euros cincuenta.`) with timing that
  reads as speech; jaw, brows and head move with emphasis.
- **Reactions**: pleased (learner got it right), kind/encouraging (learner missed), thinking/waiting.
- Head **turn and tilt** that shows the form has depth (features shift/occlude correctly).
- Transitions between states are blended, never popped.

## Deliverable

`mockups/papel-characters/<your-slug>/index.html`, one self-contained file (inline CSS/JS/SVG;
Google Fonts allowed; a JS library from a CDN is allowed only where your direction says so).

The page is a study board in quiet neutral chrome:
1. Title, one or two sentences on the idea.
2. A **live stage**: the character large (roughly phone-screen size, 390 × 844 Papel phone frame,
   in its setting, with one caption line in Fraunces and the Papel mic at the bottom), with a row
   of buttons under the frame to switch character (Marta / Julio) and trigger each state: Idle,
   Listening, Talk (plays a line), Right, Missed, Thinking. It should idle on load.
3. A **viseme / expression sheet**: small static tiles of the head in each mouth shape and each
   expression, labelled, and a turnaround strip (head at -30°, 0°, +30° or similar).
4. The second character shown in a Mac-size "plate" (wide framing) so we see it at desktop scale.

Support URL parameters so states can be screenshotted: `?char=marta|julio&state=idle|listen|talk|right|missed|think&t=<seconds>`
should render that state frozen at that time offset if `t` is given.

## Quality bar

This is the whole point of the exercise: the faces must be appealing and well constructed
(proportions, eyes that sit in sockets, a mouth that belongs to the face, hands optional). Spend your
effort on the drawing/modelling and the motion, not on page chrome. Look at your renders critically
and iterate several times; fix anything uncanny, lopsided or muddy.

## Checking your work

Do NOT use the in-app browser pane or Claude in Chrome (other agents are working in parallel).
Render headlessly and look with the Read tool:

    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --hide-scrollbars \
      --virtual-time-budget=5000 --window-size=1400,2200 --screenshot=<scratch>/shot.png \
      "file://<abs path>/index.html?char=marta&state=talk&t=0.6"

(For WebGL add `--enable-unsafe-swiftshader --use-angle=swiftshader` if the canvas comes out blank.)
Screenshots go in a scratch dir under /private/tmp, never in the project. Check several states and
both characters. Only write inside `mockups/papel-characters/<your-slug>/`.

## Report back

A few lines: path; the idea; how the 3D-ish feel and the lip-sync are achieved; **how this would be
built natively on iOS/macOS** (what tech, how hard, performance); what you could not get right.
