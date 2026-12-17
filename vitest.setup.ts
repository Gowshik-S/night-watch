// Tests run offline with no API key: drop anything that would switch Omega to a live model.
for (const name of ["OMEGA_LIVE_MODEL", "OMEGA_LIVE_VERTEX", "ANTHROPIC_API_KEY", "NW_MODEL"]) {
  Reflect.deleteProperty(process.env, name);
}
