# A GPU handoff approach for local AI: one card, model and jobs take turns

I run a local coding model on my GPU so my agent stays quick and each turn costs me nothing. The catch: that same card is exactly what the fun half of my hobby work needs — training a small TTS, generating images, rendering video. All of it wants the VRAM my model is already parked on. And I didn't want to pay for APIs (an image generator, a video generator, a cloud TTS) just to mess around on the weekend.

So my model and my GPU jobs kept colliding on one card. The alternative was babysitting the model by hand: stop it, run the job, start it back up, every single time. Annoying, and one slip left the model down right when I needed it.

I ended up building a small "GPU handoff" so the harness does this instead of me. I hand my agent a heavy job as `gpu-run <command>`, and ZCode takes it from there: it controls the local model itself, pauses it so the job gets the whole GPU, runs the job, and then revives the model on its own once the job ends. The model comes back by itself; I never stop or start it by hand. One card, no paid APIs, no second GPU, no babysitting.

## How it works

It hangs off one habit: I hand heavy jobs to my agent as `gpu-run <command>` instead of plain `<command>`. The harness catches that before it runs and takes control itself. It pauses my local model through the manager I already use, waits until the driver actually reports the memory freed, then runs the job with the card to itself. I'm not in the loop; the harness is doing the work.

Completion comes from the command's real exit code, not from watching VRAM or CPU and guessing. A job can run for an hour or three; the harness waits it out. A little background guardian holds the lock the whole time and keeps retrying the restore if the first tries stumble, so even a long job ends with the harness reviving the model on its own. And only one session holds the handoff at a time, so two jobs can't collide.

## An example: making an image

I didn't run a script by hand. I just told my agent what I wanted, in plain language — here's my actual composer:

![The prompt I typed into my agent — plain language, asking for the GPU handoff](../images/gpu-handoff/composer-prompt-en.png)

The agent took it from there, using my local image model FLUX.2 (a small diffusion model).

Here's how that ran, start to finish. The harness paused my local LLM — it was holding a few GB of VRAM — and waited for the driver to report the memory released. FLUX.2 then made the image below on a card that was otherwise full: 1024×1504, four steps. When the command exited, the harness revived the model on its own and it was ready for the next agent turn. I never touched the model once; the harness handled the whole thing, and the detour took about as long as generating the image itself.

![The image the handoff produced: a serene mountain lake at sunrise, misty peaks, cinematic golden lighting](../images/gpu-handoff/flux2-image-example.png)

The same approach is what I'd reach for on the TTS training and video generation too. Point it at whatever heavy job needs the card, and let the handoff shuffle the model out of the way.

## What the composer shows

While a job runs, a status bar above my input keeps me from guessing whether the model is paused, the job is running, or the model is coming back. Here's the journey it goes through, from ready to done:

![Helper installed, no session holds the handoff yet](../images/gpu-handoff/available-en.png)

![This session holds the handoff](../images/gpu-handoff/idle-en.png)

![Freeing GPU memory before the job](../images/gpu-handoff/releasing-en.png)

![GPU job in progress, model paused](../images/gpu-handoff/running-en.png)

![Restoring the local model after the job](../images/gpu-handoff/restoring-en.png)

![Something needs attention — retry recovery](../images/gpu-handoff/failed-en.png)

## Why you don't need my fork

I'm not recommending you use my modified ZCode. This is my setup, on my machine, with the local model manager I already run. It's not a product and I'm not selling it. If you're curious, you can see how it all fits together in my fork of ZCode — [github.com/Killea/ZCodePlus](https://github.com/Killea/ZCodePlus).

If you want this for yourself, don't install my fork. Take the idea and have your agent build it on your own harness: completion judged by the command's exit code, a lock so only one job runs at a time, a single authorized session, and a guardian that finishes the restore. Those parts are generic and travel well. The only piece that's specific to me is the small adapter that talks to my model server: stop it, wait for VRAM, start it, health-check. Swap that for however your local model is served, and the rest stands on its own.

## Who this is for

If you run AI locally and you've ever had a model sitting on VRAM you needed for something else, this is worth an afternoon. Friends who already run their own models locally will get the most out of it — you've got the pieces, you just need the handoff.

For the full state machine, locking, and interface contract, the technical spec is in [gpu-handoff.md](gpu-handoff.md).