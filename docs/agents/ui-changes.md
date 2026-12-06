# UI changes

A PR that changes anything a person sees is not done until it shows the result.

1. Run the change: the `run` skill, or the preview tools against a dev server
   (`docs/scripts.md` covers screenshot capture).
2. Capture before (from `main`) and after, in light and dark when colours changed, and at a narrow
   width when layout changed.
3. Upload them with the `image_publish` tool and embed the links in the PR body. Never commit
   screenshots.
4. Show the after images in your final message, so the user doesn't have to ask
   "can I see the results?".

For interactions (hover, drag, animation), record a short clip with the preview recording tools.
If the UI cannot run in your environment, say exactly which states you could not check.
