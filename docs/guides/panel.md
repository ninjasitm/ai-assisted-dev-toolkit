# Factory panel

The Factory panel shows your project's Factory jobs inside [OpenChamber](https://openchamber.dev). You see what your agent is doing, and you answer its questions and approve its work in the same place.

![The Factory panel on the Jobs page for an example shop: six jobs by stage, with one question and one approval waiting for you](images/factory-panel.png)

The panel is for people who use OpenChamber and Factory in a project.

## What you need

- OpenChamber on the computer that runs its server. Build the panel on that computer: its zip works only on the same operating system and processor type. You can connect to that server from another computer or a phone. Nothing is needed on the device you view it from.
- Node 18 or newer, for the `npx` commands.
- Factory set up in your project. The guided installer offers the panel only in a project where Factory is set up.

## Install the panel

Pick one way.

1. **Guided installer.** In a terminal in your project, run `npx nitm-ai-assisted-dev-toolkit install`, `patch` or `upgrade`. When it asks `Add the Factory panel to OpenChamber?`, answer `y`. The installer asks only in a terminal, and only when OpenChamber is installed on this computer.
2. **Link in OpenChamber chat.** Run `npx nitm-ai-assisted-dev-toolkit factory panel --link`. Open the link it prints in OpenChamber chat.
3. **Zip file.** Run `npx nitm-ai-assisted-dev-toolkit factory panel`. It prints the path of a zip file. In OpenChamber, go to Settings > Extensions > Add, choose that file, and approve it.

Answering `y` only builds the zip. Then follow the install link in OpenChamber chat, or add the zip under Settings > Extensions > Add, and approve it.

`--apply` never builds the panel. Only the guided question does, or the commands above.

The zip file name ends with the kind of computer it was built for. OpenChamber keeps its own copy, so delete the zip file after the panel is installed.

## Full account access

OpenChamber asks you to approve the panel. The panel's service runs as you, with full account access. Approve it in the OpenChamber that runs on the server's computer, and only for a zip you built there yourself.

## Update the panel

Run `npx nitm-ai-assisted-dev-toolkit factory panel` again with the new version. Add the new zip. OpenChamber does not check zip files for updates. It says the extension is already installed. Choose **Reinstall**, then approve it again.

The guided installer offers the update when the installed panel is older than this toolkit. When the panel is up to date, it says so.

## Remove the panel

In OpenChamber, go to Settings > Extensions and remove the panel. Delete any zip file you still have.

## The pages

The panel has these pages:

| Page | What it shows |
| --- | --- |
| Needs you | Decisions waiting for you |
| Jobs | Every job and its current stage |
| Analytics | Counts and timings for a period |
| Evals | Setup checks, practice exercises and results |

Analytics and Evals appear only when the server offers them.

### Needs you

Each card is one decision: a question, a Spec or Plan to confirm, work to approve, or a stopped job. Picking an option does not send it. Press **Send**.

The app saves your answer. Your agent picks it up on its next run. If a card says "Saved. Not picked up yet", copy `/nitm:factory start <job-id>` into your agent. In the OpenChamber panel, you can instead review the text and open chat before you ask OpenChamber to send it. OpenChamber chooses the open chat when it sends. Copy stays available if no chat is open or sending fails.

**Approve** under `local` allows one thing: your agent merges that exact work into the base branch on this computer. Nothing is pushed, published or deployed. Under `push-mr`, Approve can also lead to a push and a request, but only where consent already stands (`auto-pr` on, or `/nitm:factory approve` in chat). The card says which. Neither covers a forge merge or a deploy. If the work changes while you read it, your choice is cleared.

### Jobs

Closed jobs (merged or abandoned) stay hidden until you choose **Show closed**. On a phone, that is the eye button. You can search by title or job name.

A stopped job offers two choices:

- **Try again**: your agent picks up where it stopped. No approval is skipped.
- **Leave it stopped**: nothing runs. The work and files are kept.

The **Actions** menu, beside the Jobs title, handles closed jobs:

| Action | Effect |
| --- | --- |
| Archive closed jobs | Moves them to the archive. Nothing is deleted. |
| Delete closed jobs | Permanently deletes them and their records. This cannot be undone. Code and branches stay. |

Both actions show the list first. Skipped jobs are listed with a reason. A delete that stopped is finished by running it again. It removes only entries whose path, kind and content (for folders, identity) match the confirmed list. A file replaced by a byte-identical one counts as the confirmed file. If Git does not answer in time, archive and delete stop and ask you to try again.

### Analytics

Analytics counts steps reached, merges, stops, answers, review rounds, findings, failed checks and rework. Records hold counts, timings and short names, not free text. Everything stays on this computer.

- **When it is on:** the first install in a project turns it on and says so. Later installs, `patch` and `upgrade` never change your choice. The choice is per project. A new project starts with it on, even if you turned it off in another project.
- **How much it keeps:** two years, with a 64 MiB storage budget per repository. A batch that does not fit is dropped, and its days are marked partial. Maintenance drops the oldest days first. The report gives the first day with complete data. Two days after a day ends, token, cost and skill records are added up per job. The exact time of each step is no longer kept.
- **Turn it off:** `npx nitm-ai-assisted-dev-toolkit engine run -- analytics off`. Nothing is counted until you select **Turn on** in Analytics, or run the same command with `on`.
- **Erase it:** `npx nitm-ai-assisted-dev-toolkit engine run -- analytics erase`. This turns counting off and starts a new record, so earlier history no longer appears. Use **Turn on** in Analytics, or the `on` command, to resume. If the folder holds something that is not an Analytics file, it stays. The command fails and lists it under `left`. Look at it, then erase again.

### Evals

| Tab | What it is for |
| --- | --- |
| Status | Setup checks. They read your files and change nothing. Under Not needed here, **Remove** deletes unedited toolkit files you do not need, after asking. |
| Exercises | Practice tasks by level, on Linux or WSL 2. Use your own API key. The chosen paid model costs money. |
| Results | Earlier setup checks and exercise runs. |

A setup check shows whether your files look set up correctly. It does not test whether your agent follows the rules. You can copy a fix prompt, or review it and send it to a chat from the panel. Your agent then proposes the change for you to review.

## Send to chat and Send when free

Some messages go to your open chat in this project. You see the text first, and you press the button.

- **Send to chat** sends the message now.
- **Send when free** appears only when the open chat is busy. The message waits and is sent when that chat is open and free for two seconds.
- Only one message can wait at a time. If you ask for another, the panel asks whether to replace the waiting one. Choose **Cancel** in that question to keep it.
- To stop a waiting message, choose **Cancel** beside it at the top of the page.
- If you open another chat, the waiting message pauses. It goes on when you return to the first chat.
- A waiting message for a setup check is cancelled if you change that check or it is resolved.
- **Keep the panel open.** If you close the panel, a waiting message is dropped.
- A waiting message is cancelled if the project changes, or if the chat is deleted or moved.
- OpenChamber picks the open chat when it receives the message, not when the panel last checked. Check the chat if the target changed.
- A message longer than 16,000 characters cannot be sent. Copy it and paste it into the chat.
- If OpenChamber does not answer, the message may have been sent. Check the chat before you send it again.

## Use it from another computer

Connect to an OpenChamber server from another computer or a phone, and the panel runs on the server's computer. Install it once there, for that computer's system. Nothing is needed on the device you view it from.

Build another zip only for a different computer that runs its own OpenChamber server. A zip works only on the operating system and processor type it was built for.

The layout changes on a phone, and the same pages and buttons are there.

## Open the same screens in a browser

Without OpenChamber, you can open the same screens in a browser. In a terminal in your project, run:

```bash
npx nitm-ai-assisted-dev-toolkit factory ui
```

It prints a link that works only on this computer. No browser opens. Paste the link into a browser, and keep the terminal open. Press Enter for a new link. The old link and open tabs then stop working. Press Ctrl+C to stop. This command needs an interactive terminal.

## Common problems

| Message or sign | What to do |
| --- | --- |
| The host connection is not answering. Close and reopen the panel. | Close the panel and open it again. |
| Allow the Factory service in Settings → Extensions, then retry. | Allow the service in OpenChamber's Settings, then try again. |
| The Factory extension is paused in Settings. | Check Settings → Extensions. |
| This OpenChamber is too old for Factory. Update it. | Update OpenChamber. |
| Not listed yet | The job exists only as a file in the project. Check the file. Then run the command shown in the card in your agent. Nothing is brought in by itself. |
| From an older version | The job was made by an older version of the toolkit. It is left as it is. |
| Can't be read | Ask your agent to repair the job. The other jobs are not affected. |

**Problems?** Report them at https://github.com/ninjasitm/ai-assisted-dev-toolkit/issues
