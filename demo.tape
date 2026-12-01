# VHS script for the README GIF: https://github.com/charmbracelet/vhs
# Run from the repo root:  vhs demo.tape
# Uses the example session in test/fixtures, so it needs no real sessions on your machine.

Output demo.gif

Set Shell "bash"
Set FontSize 14
Set Width 1400
Set Height 900
Set TypingSpeed 40ms
Set Theme "Builtin Dark"

Hide
Type "export CLAUDE_CONFIG_DIR=$PWD/test/fixtures/claude TZ=UTC && clear"
Enter
Show

Type "npx burnwhy --session 4f1c2d9e --fixes 4"
Sleep 500ms
Enter
Sleep 6s
