# Changelog

## [1.2.1] - 2027-01-01

Patch release to update to vsce's new release process.

## [1.2.0] - 2026-12-30 (didn't publish)

- Upgrading a file with `convert-ly` works on Linux and macOS. It was looking for the Python interpreter that only LilyPond's Windows releases put beside `lilypond`.
- You no longer need to set `lilypondStudio.executablePath` if `lilypond` is on your `PATH`. Before, the extension could engrave with it, but not find the files installed alongside, so `convert-ly` could fail and completions could be missing. It also follows symlinks to `lilypond`, such as the ones Homebrew makes.
- "LilyPond: Show Diagnostics" reports where it found `lilypond` on your `PATH`, instead of calling it missing. It also reports on the executable when LilyPond couldn't be detected.
- The PDF preview no longer gets slower the longer you work. It kept every version of the PDF it had shown in memory, so after many engraves it could take 10 seconds or more to show the new one; now it lets each old one go once the new one is on screen.
- The PDF preview shows a new engrave sooner: it draws the pages in view first, then each of the rest as you scroll near it.
- More debug output in the log, timing each step from starting an engrave to showing the new PDF.
- Clicking a note in the PDF preview no longer scrolls the preview away from it. It could jump to wherever the cursor had been in the source file before the click, or back to an earlier copy of music that's engraved more than once.

## [1.1.0] - 2026-11-21

- Adds a formatter, which reindents a file (or selection) by its nesting of `{ }`, `<< >>`, `#{ #}` and Scheme parentheses. It keeps the file's line breaks, and leaves lines starting inside block comments and multi-line strings alone.
- Pressing Enter before a `}`, `>>` or `#}` moves it back out to the level of its opener, and a line that opens a `{` or `<<` without closing it indents the next line, even when there's music after the opener.
- The PDF preview works with more than one file:
    - It opens as a preview tab, which you can pin to keep that PDF open. You can have any number of PDFs open at once, each in its own tab.
    - Point-and-click works with `\include`d files: clicking in the PDF opens whichever file the notation came from, and selecting text in any file highlights its notation in every open PDF.
    - Switching to an `\include`d file no longer replaces the preview of the score that includes it.
    - A tab group the preview opens is locked, so files you open from the explorer go to the group you were editing in. Turn this off with the `workbench.editor.autoLockGroups` setting.
- The PDF preview scrolls to the notation you select or put the cursor on, if it's off screen. Turn this off with the "Follow cursor" checkbox in the preview's toolbar; ticking it again scrolls to where the cursor is now.
- The PDF preview reloads reliably after an engrave, and keeps its scroll position. LilyPond replaces the PDF rather than rewriting it, which the preview sometimes missed, and one engrave could reload the preview twice and lose its place.
- Zooming the PDF preview with its buttons, switching to fit width or fit page, and resizing it keep the middle of the view in place, instead of going back to the first page. Redrawing or reloading the preview no longer flashes back to the first page while the new pages are drawn.
- A PDF page zoomed wider than the preview can be scrolled all the way to its left edge.

## [1.0.1] - 2026-09-07

- Updates lyrics highlighting using semantic tokens from the LSP server. This makes commands inside lyrics, and starting lyrics with `\new SomeContext`, which are too complex for the TM grammar to handle, highlight reliably.
- Improves the use of build tasks:
    - They're contributed when you're looking at a PDF preview.
    - The `file` option in a JSON build task overrides the open file, if set. (This doesn't change what happens if you don't have a tasks.json file.)
    - More debug output in the log/diagnostics.

## [1.0.0] - 2026-08-30

- Uses LSP server for a lot more understanding of the file:-
    - Understands commands, contexts, and context instances. These now participate in go-to-definition and find-references within user files, and completions.
    - Commands offer hover help and signature help. Most of the help texts are pulled from the docstrings in the active install, so they're not always very helpful for end-users.
    - Support 2.26
- Add an output directory for engraved files, as the `lilypondStudio.outputDirectory` setting or an `outputDirectory` property on an individual task in `tasks.json`. The directory is created if it doesn't exist, and the preview finds PDFs there without waiting for a build to run.
- Build options can now be set per task in `tasks.json`, falling back to the `lilypondStudio` settings: `includeDirs` as well as the new `commandOptions` for anything else you want to put on the LilyPond command line.
- Custom `lilypond` tasks written in `tasks.json` can now be run at all: the task provider previously declined to resolve them.
- Engrave-on-save now reuses the whole definition of the task you last ran, not just its preview/publish mode, so it engraves to the same place.

## [0.2.1] - 2026-07-26

As 0.2.0 but also fixes an alarming error message from the PDF viewer fix that wasn't visible until the .vsix was tested. This also makes it much quicker to load!

## [0.2.0] - test only, unreleased

Big changes!

- Fix packaging problem that stopped the PDF viewer working in the first version. (It worked when built locally, just the vsix was missing the files.)
- Fix problem parser so errors from lilypond show up in the right place.
- Add language server to enable language server features including a bunch of code actions and error checking.
- Add more detail to the non-LSP syntax parsing.
- Add engrave-on-save option.
- Add "Report issue..." support with debug info

## [0.1.0] - 2026-03-25

First release.