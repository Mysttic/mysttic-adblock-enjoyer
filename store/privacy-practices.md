# Privacy tab answers

Copy each block into the matching field of the Privacy tab in the Developer Dashboard.

## Single purpose

```
Takes away what websites do to people who use an ad blocker. It stops the Ad-Shield anti-adblock script from blanking the page, showing its "Please allow ads on this site" dialog and redirecting the user, and it removes the wait YouTube puts in front of a video whose ads were blocked. The extension has no other features and blocks no ads itself.
```

## Permission justification

The manifest declares no API permissions. The only access is the host matches of the two
content scripts, `*://*/*` and `*://www.youtube.com/*`, which the dashboard lists as host
permission.

```
The content script must run at document_start on every site, because Ad-Shield is embedded on many unrelated websites and has to be neutralised before the page's own scripts execute. There is no list of affected sites to restrict it to. The script only inspects <script> elements for Ad-Shield's code signature and changes the two matching elements (it removes their onload/onerror/src attributes and sets a non-executable type). It reads no page text, form data, cookies or browsing history, and it makes no network requests. On pages without Ad-Shield it disconnects its observer when the document has finished parsing.

On www.youtube.com a second content script runs in the page's main world, because it needs the page's own video player, which the isolated world cannot reach. While a video has not started it reads the first bytes of the video stream's replies to recognise an order to wait, and the player's data about the current video to see whether ads are planned. When the player is held back for ads that an ad blocker removed, it calls the player's own method to load the video again. It makes no network requests of its own and sends nothing anywhere.
```

## Remote code

Select "No, I am not using remote code".

```
All code ships in the package. The extension loads no remote scripts and uses no eval.
```

## Data usage

- Leave every data collection box unchecked. The extension collects no user data.
- Tick all the certification statements. They hold: no data is sold, used or transferred.

## Privacy policy

The policy is [`PRIVACY.md`](../PRIVACY.md) in this repository. Paste its public address:

```
https://github.com/Mysttic/mysttic-adblock-enjoyer/blob/main/PRIVACY.md
```

The address opens without signing in only while the repository is public. Check that before
a submission, because the store and its reviewers must be able to read it.
