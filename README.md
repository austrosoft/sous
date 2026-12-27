# Sous

A cooking companion for Claude. Sous gives Claude a **shared kitchen board** you can glance at with wet hands, and **camera "eyes"** it can look through when you ask.

- **Board:** a phone-, tablet- and laptop-friendly web page that shows the current step large, the next steps smaller, and timers pinned to the top. It's dark, has big text, and fits on one screen with no scrolling. Tap **Done** to tick a step, or let Claude tick it. Every open screen stays in sync.
- **Several dishes:** ask Claude for a whole dinner and every dish goes on one timeline. The board shows the step that is due next, tagged with its dish, and **Plan** shows all dishes on one time axis with a line for now. More than 5 minutes behind, one button shifts everything.
- **Sous:** the board's animated sous chef. Sous greets you, cheers when you tick a step, writes new steps in, and shouts when a timer rings. Claude can put a line in Sous's speech bubble.
- **Eyes:** open the same page on a spare phone, tap **Eye**, name it (for example *Stove*), and prop it up. When you say "Claude, check Stove", Claude takes one picture and judges it. Pictures are taken only on request, or while a watch you asked for is running, and are never written to disk.
- **Timers:** set them on the board or by voice through Claude. They run on the server and are saved, so they survive a closed board or a restart. When one ends, every open board rings until someone taps **Got it**, and your phone gets a push (repeated once after 60 seconds).
- **Temperatures:** read out the probe ("fish is at 122") and the board shows the reading, the target and when it should get there, based on the last few minutes. Tap the card to type a reading. It rings once when the target is reached.
- **Watching (optional):** say "watch the onions every minute for 5 minutes". The server takes a photo at each interval, compares it with the first and previous ones using a vision model (Gemini or Claude), and leaves a note on the board. Done rings a soft "bing bing"; trouble rings the loud alarm.
- **Cook log:** Sous writes down what really happened: steps, timers, temperatures, camera checks and notes, with kitchen times. Claude uses it to put real timings in the recipe afterwards. Kept for 90 days, without photos.
- **Recipes (optional):** Claude reads Markdown recipes from a GitHub repository, saves drafts to a `wip/` folder, and promotes them when you're happy with them. On the board, **📖 Recipes** lists everything in the repository (drafts first, then by last made, with the verdict from the recipes README) and shows each one in full. **Cook this** marks a recipe as picked; say "I picked a recipe, let's cook" and Claude turns it into steps.

It's a single Node server that hosts an MCP endpoint (for Claude), the web page, and a WebSocket that keeps screens in sync.

## Run it

```sh
npm install
cp .env.example .env   # set SOUS_TOKEN at least
npm run dev            # or: npm run build && npm start
```

Open `http://localhost:3000` and enter your `SOUS_TOKEN` (the "kitchen key"). You can also open `https://your-host/#k=YOUR_TOKEN` once, for example from a QR code. The key stays in the browser, and the part after `#` is never sent to the server.

Camera access needs HTTPS (or `localhost`), so use a deployed URL for the eye phone.

### Configuration

See [`.env.example`](.env.example).

| Variable | Required | What it does |
|---|---|---|
| `SOUS_TOKEN` | yes | Shared secret (6+ characters, longer is safer) for the board, cameras and MCP endpoint. After 10 wrong tries, an address is locked out for 15 minutes |
| `PORT` | no | Defaults to 3000 |
| `PUBLIC_URL` | no | Board URL shown to Claude. On Railway it comes from `RAILWAY_PUBLIC_DOMAIN` |
| `TRUST_PROXY` | no | How many reverse proxies stand in front of Sous, so that the lockout sees the real caller. Not needed on Railway. Default 0: `X-Forwarded-For` is ignored |
| `DATA_DIR` | no | Keeps the board (`board.json`) and timers, alerts and the cook log (`sous.db`, SQLite) across restarts |
| `KITCHEN_TZ` | no | Time zone for every clock time Sous writes, default `Europe/Zurich` |
| `NOTIFY_URL` | no | Phone push when a timer ends: an [ntfy](https://ntfy.sh) topic URL, or any webhook that takes a text body. Use a long random topic, since anyone who knows a public topic can read it |
| `NOTIFY_TOKEN` | no | Sent as `Authorization: Bearer …`, for a protected ntfy topic |
| `GEMINI_API_KEY` | for watching and low token mode | Lets the server judge photos during a camera watch. Each check is one Gemini request with up to three photos, sent to Google with storage turned off. On Google's free tier, Google may use them to improve its products |
| `GEMINI_API_KEY_PRIMARY` | no | A second Gemini key, used first. When it fails for any reason, or is removed, `GEMINI_API_KEY` takes over, and the board and one phone push say so. If both fail, a running watch rings too |
| `ANTHROPIC_API_KEY` | instead of Gemini | The same with Claude, used when there is no Gemini key or `SOUS_VISION_MODEL` is a Claude model. Photos go to Anthropic |
| `SOUS_VISION_MODEL` | no | Model for camera watches, default `gemini-4-hydrogen` (or `claude-opus-5-6` with only an Anthropic key). `gemini-3.5-flash-lite` is cheaper. The server makes one small test request with it at each start and logs the result |
| `RECIPES_REPO` | no | `owner/name` of a GitHub repository with Markdown recipes. Without it, the recipe tools are off |
| `GITHUB_TOKEN` | for private repos or saving | Fine-grained token limited to that repository, with **Contents: Read and write** |
| `RECIPES_BRANCH` | no | Defaults to the repository's default branch |
| `RECIPES_WIP_DIR` | no | Drafts folder, default `wip` |

### Deploy on Railway

1. Create a service from this repository. `railway.json` sets the build, start and health check.
2. Set `SOUS_TOKEN` (and the recipe variables if you want them).
3. Generate a domain.

Railway runs one instance, and Sous keeps the board in memory (plus `DATA_DIR`), so don't scale it beyond one replica.

## Connect Claude

In Claude, go to **Settings → Connectors → Add custom connector** and use:

```
https://your-host/mcp/YOUR_SOUS_TOKEN
```

The token in the path is the authentication, so treat this URL like a password. Clients that can send headers can use `https://your-host/mcp` with `Authorization: Bearer YOUR_SOUS_TOKEN` instead.

### Tools

| Tool | What it does |
|---|---|
| `get_board` | Shows the current time (with planned dishes: how far behind you are, what is due now and next), the recipe, the steps (with ids and done state), the current step, running timers with when they ring, and alerts that fired with whether they were acknowledged |
| `show_recipe` | Replaces the board with a title plus `prep` (mise en place) and `cook` steps |
| `add_dish` / `remove_dish` | Adds a dish next to the others, with a serving time and planned starts, or works the starts back from the serving time when every step has its minutes. `remove_dish` takes one off |
| `shift_plan` | Moves all steps still to do, and the serving times, for one dish or all of them. Never touches timers |
| `complete_step` / `reopen_step` | Ticks a step or un-ticks one (`current`, `last`, an id, or a position) |
| `add_steps` / `edit_step` / `remove_step` | Changes the plan mid-cook |
| `clear_board` | Empties the board |
| `set_timer` / `adjust_timer` / `cancel_timer` | Manages timers. `set_timer` takes a duration or a clock time (`at: "19:45"`), and replies say when each one rings. `then` lines up timers that follow ("flip", then "out"): each starts when the one before it is acknowledged. `cancel_timer` without a name stops the ringing or only timer, and drops what was to follow. `adjust_timer` also extends camera watches; without an amount it runs the same length again |
| `next_timer` | "I flipped early": ends a timer without ringing and starts the one that follows it |
| `wait_for_alert` | Experimental: stays open until something rings, for up to 220 seconds (Claude drops tool calls at 240), so Claude can speak up by itself |
| `log_temp` / `clear_temp` | Notes a temperature and its target. From the third reading it replies with the rise per minute and a range for when the target is reached. `clear_temp` takes it off the board |
| `acknowledge_alert` | Dismisses whatever is ringing (timer or watch) on every board and cancels the repeat push. With nothing ringing, closes panels left open |
| `list_cameras` | Lists the connected eyes, and any lost in the last hour |
| `look` | Takes one full-resolution photo with an eye and returns it to Claude; `region` zooms into part of the frame at native resolution, `light` turns on the torch or flash for that one shot. `answer_as: "text"` has Gemini answer `question` in words instead |
| `low_token_mode` | Makes `look` answer in words by default, to save Claude usage. Also a switch under **Eye** on the board. Needs `GEMINI_API_KEY` |
| `start_watch` | Watches something through an eye: checks at an interval, leaves a note on the board each time, and rings when it is done, looks wrong, can't be seen or time runs out |
| `watch_status` | Latest verdict, history and latest photo of a watch |
| `stop_watch` | Stops a watch, or all of them, and clears it off the board |
| `log_note` / `get_cook_log` | Adds a note to the cook log, or reads the timeline: the current cook (since the last gap of 4 hours or more), or from `since` to `until` |
| `tick_items` | Ticks ingredients and tools off by name |
| `list_recipes` / `get_recipe` | Finds (with a loose search) and reads recipes in the repository |
| `save_recipe` | Commits a recipe, to `wip/` by default. Never the README or hidden folders |
| `promote_recipe` | Moves a draft out of `wip/` |
| `delete_recipe` | Deletes a file (it stays in git history) |

While something is ringing, every tool reply also ends with a line saying what (for a camera watch, with what it saw), so Claude finds out the next time it does anything.

A typical session: "Let's make the Hungarian duck." Claude calls `get_recipe` and then `show_recipe`, and the board fills. "Done with the shallots." Claude calls `complete_step`. "Check Stove, how's the sear?" Claude calls `look`, says it needs another minute, and calls `set_timer`.

## Tips for alarms

- Browsers block sound until the page is tapped. If the board says **Sound is off**, tap **Turn sound on**: it plays the real alarm once.
- Keep the board open in the foreground. It asks the screen to stay on, and warns you if the browser won't allow it.

## Board and camera on one device

Tap **Eye** and choose **Keep the board, camera behind it**. The board stays as it is, and the front camera (the one facing you, handy for watching you chop) runs behind it. The live picture sits in the Eye button; tap it to aim, switch camera, rename or turn it off. The page has to stay open and on screen: browsers stop the camera when you switch apps.

## Tips for the eye phone

- Keep the Sous page open in the foreground. It asks the screen to stay on, but if the phone locks anyway, turn off Auto-Lock while cooking.
- **Lens** cycles through the phone's cameras (wide, ultra wide, telephoto, front); the label at the top shows which one and the photo size. On iOS 18.4+ the eye shoots real photos through the phone's photo pipeline; older browsers fall back to video frames.
- Clean the lens and give it light: the biggest quality wins are a steady mount, a clean lens and a lit pan.
- **Rename** changes the name Claude uses.
- If you reload the page, it comes back as the same eye.

## Camera warnings

If an eye drops off while you're cooking (steps still open, or a timer or watch running) and isn't back within 30 seconds, the board says so with a soft sound and your phone gets one push. It clears by itself when the camera returns. Turning the eye off with its button is fine.

A low battery works the same way. Android's Chrome reports it by itself. Safari doesn't let web pages read the battery, so on an iPhone or iPad set it up once in the **Shortcuts** app, on the device that is the camera:

1. **Automation → + → Battery Level**, choose **Falls Below 20%** and **Run Immediately**.
2. Add the action **Get Contents of URL** with `https://your-host/api/eye-battery`.
3. Open its details: Method **POST**, a header `Authorization` with the value `Bearer YOUR_SOUS_TOKEN`, and Request Body **JSON** with `camera` (text, the eye's name, for example `stove`) and `level` (number, `20`). For the exact level, add **Get Battery Level** before it and use its result.
4. For a last warning, make a second automation for **Falls Below 10%** with `level` `10`.

Each camera warns at most every 30 minutes, and again at 10% or below. Levels above 20 clear the warning. To try it:

```sh
curl -X POST https://your-host/api/eye-battery -H "Authorization: Bearer YOUR_SOUS_TOKEN" \
  -H "Content-Type: application/json" -d '{"camera":"stove","level":20}'
```

## Development

```sh
npm test          # unit and integration tests
npm run typecheck
```

`src/board.ts` is the board state, `src/clock.ts` handles kitchen clock times, `src/plan.ts` orders several dishes by time, `src/store.ts` saves timers and alerts, `src/alarms.ts` raises alerts and sends pushes through `src/notify.ts`, `src/cameras.ts` is the eye registry and on-demand capture, `src/temps.ts` estimates when a temperature reaches its target, `src/cooklog.ts` words the cook log, `src/guard.ts` warns when an eye drops off or runs low, `src/watches.ts` runs camera watches with `src/vision.ts` judging each photo, `src/recipes.ts` is the GitHub-backed recipe store, `src/outage.ts` tells you when a Gemini key fails, `src/lockout.ts` limits wrong keys per address, `src/mcp.ts` holds the MCP tools, and `src/index.ts` is the HTTP, WebSocket and auth layer. The UI is plain HTML, CSS and JS in `public/` with no build step.

## License

MIT
