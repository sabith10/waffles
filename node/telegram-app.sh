# Sourced by build.sh and mac-app/build.sh: the Telegram app id, written into the program when the
# build machine has one (WAFFLES_TELEGRAM_API_ID and WAFFLES_TELEGRAM_API_HASH, from my.telegram.org).
# Without them the program is built all the same, and has no Telegram (src/bridges/telegram-client.ts).
# Use as: bun build … $(telegram_defines)   (the values hold no spaces)
telegram_defines() {
  if [ -n "${WAFFLES_TELEGRAM_API_ID:-}" ] && [ -n "${WAFFLES_TELEGRAM_API_HASH:-}" ]; then
    printf '%s %s' "--define=process.env.WAFFLES_TELEGRAM_API_ID=\"$WAFFLES_TELEGRAM_API_ID\"" "--define=process.env.WAFFLES_TELEGRAM_API_HASH=\"$WAFFLES_TELEGRAM_API_HASH\""
  fi
}
