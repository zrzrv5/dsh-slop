# Workbench

Workbench lets you check work on a Machine without leaving the Chat: browse and edit files, open a terminal, and look at structures and trajectories. It uses the connection you already signed in to with [Machine](machine.md). It never signs in by itself and installs nothing on the Machine.

![The viewer beside a Chat](images/viewer.webp)

## Files

Open the **Machine files** tab in DSH's sidebar and pick a connected Machine. You can browse, create files and folders, rename, delete, compare two files and edit text files up to 8 MB.

Saving never overwrites silently. If the file changed on the Machine after you opened it, for example because the Agent edited it, you see both versions and decide what to save. Unsaved text survives a lost connection. It does not survive reloading the page; the browser asks first.

![Both versions of a file that changed](images/conflict.webp)

## Terminal

**Open terminal here** opens a shell in that folder, in DSH's own terminal. Files, terminals and the Agent share one SSH connection, and at most four terminals can be open per Machine. If the server allows no further session, Workbench says so instead of asking you to sign in again.

## Structures and trajectories

Select a file in **Machine files**, or press a picture in Chat.

| Program | What opens |
| --- | --- |
| LAMMPS | Dump files, also `.gz` and in restart parts; data files |
| VASP | POSCAR, CONTCAR, XDATCAR, OUTCAR; a folder with numbered NEB images |
| DeePMD | A system folder with `type.raw` |

- **The first frame appears at once.** The rest is read in the background. Compressed files are read directly and never unpacked to disk.
- **Running jobs.** A dump that is still being written stays open, and the viewer offers the new frames when it finds them. It checks once a minute.
- **Looking.** Play and step through frames, hide elements, cut a slice, look along an axis, and pick two atoms to measure their distance.
- **Slow computers.** Set **Quality** to *Fast* in the viewer's controls. *Automatic* lowers the quality by itself when the picture falls behind. The choice is kept per device.

## In Chat

![Two structures shown in Chat](images/chat-card.webp)

Ask the Agent to show a structure. It can come from a Machine or from the Chat's own workspace on this computer. The card has a picture, the atom counts, and buttons for the sidebar and the folder. Press the picture to turn it.

The Agent does not see the picture, and the card does not say that a structure is right. That is for you to judge.

## Limits

- Structures cannot be edited in the viewer.
- Files on this computer open from a Chat card only, not from DSH's own file tree.
- The terminal has run on macOS only.
- Large trajectories need memory on the computer that runs DSH: about 900 MB was seen after a long session with several large files.

Full contract: [internals/workbench.md](internals/workbench.md).
