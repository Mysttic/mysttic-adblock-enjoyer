# Notes for reviewers

Paste the block below into the test instructions for reviewers.

```
This extension has no user interface. It is two content scripts. The first prevents the Ad-Shield anti-adblock script from blanking pages and redirecting users. The second removes the wait YouTube puts in front of a video for users whose ad blocker removed its ads.

How to verify it:

1. Without the extension, open DevTools on https://haps.pl/ , open "Network request blocking" (More tools), add the patterns *html-load.com* and *content-loader.com* , enable blocking and reload. The page content is replaced by a full-page "allow ads" message from report.error-report.com. On some setups it is a "Please allow ads on this site. Click OK to learn more." dialog instead. This is what users of DNS based or list based blockers see.

2. Install the extension and repeat step 1. The page loads normally.

3. The YouTube part only shows with an ad blocker that removes YouTube's video ads. With one installed and without this extension, some videos on www.youtube.com start with a spinner of ten seconds or more. With this extension they start at once. Without an ad blocker nothing changes: ads play as usual.

What the extension does: at document_start it looks for the two Ad-Shield script tags (the loader with packed onload/onerror attributes and the inline watchdog), recognises them by their code signature, and makes them non-executable before the browser runs them. It changes nothing else on the page.

On www.youtube.com a second script runs in the page's main world, because it needs the page's own video player. When the video stream answers the player with an order to wait, which is what happens when an ad blocker removed the ads from the player's data, and the player has no ads to show, the script calls the player's own method to load the video again, so that it is requested without an ad break.

It makes no network requests of its own, stores nothing and collects no data. It needs to run on all sites because Ad-Shield is embedded on many unrelated sites and must be stopped before page scripts run.

Other pages that used the same loader when this was written: https://www.whathifi.com/ and https://www.pcgamer.com/ .
```

Steps 1 and 2 were checked on 2026-11-24 in Chrome with the same request blocking that DevTools
uses:

```sh
node tools/cdp-run.js --block "*html-load.com*" --block "*content-loader.com*" https://haps.pl/ | node tools/summarize.js
```

Add `--ext extension` for step 2. Run them again before a submission, because the sites can
change.

Step 3 was checked on 2026-12-03 with the command below, which emulates a blocker in a
throwaway Chrome profile. YouTube ordered waits of 4 to 21 seconds, and without the extension
the videos sat each one out. With it they started after 1 to 3 seconds. Without a blocker the
ads played and the extension did nothing.

```sh
npm run e2e:youtube
```
