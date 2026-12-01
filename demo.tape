# VHS script for the README GIF: https://github.com/charmbracelet/vhs
# Run from the repo root:  vhs demo.tape
# Uses the example session that ships with burnwhy (--demo), so it needs no sessions of your own.

Output demo.gif

Set Shell "bash"
Set FontSize 14
Set Width 1400
Set Height 900
Set TypingSpeed 40ms
Set Theme "Builtin Dark"

Hide
Type "export TZ=UTC && clear"
Enter
Show

Type "npx burnwhy --demo --fixes 4"
Sleep 500ms
Enter
Sleep 6s
