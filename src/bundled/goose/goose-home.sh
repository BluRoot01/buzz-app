# Makes Buzz's goose home and prints it. The plugin runs it as `bash -c` (see
# home.ts) and starts every goose with the home as `GOOSE_PATH_ROOT`, so Buzz
# agents' sessions stay out of the ones the user's other goose clients list.
# goose keeps its config, data and state under that root. Buzz links in only
# the config, so the provider, model and keys the user set up stay shared, and
# never replaces a file in the way.
set -eu

# Shared by every Buzz build on this computer, as before, when Buzz used the
# user's goose home.
if [ "$(uname)" = Darwin ]; then
  home="$HOME/Library/Application Support/Buzz/goose-home"
else
  home="${XDG_DATA_HOME:-$HOME/.local/share}/buzz/goose-home"
fi
config="${XDG_CONFIG_HOME:-$HOME/.config}/goose"

mkdir -p "$config"
mkdir -p -m 700 "$home"
[ -e "$home/config" ] || [ -L "$home/config" ] || ln -s "$config" "$home/config"
printf '%s\n' "$home"
