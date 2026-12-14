/// <reference path="./native.d.ts" />
import { lua, lauxlib, lualib, to_luastring as bytes, to_jsstring as str } from "fengari";
import { engine } from "./session";

engine(({ source, input }, write) => {
  const L = lauxlib.luaL_newstate();
  try {
    for (const name of ["base", "math", "table", "string", "utf8", "coroutine"]) {
      lauxlib.luaL_requiref(L, bytes(name === "base" ? "_G" : name), lualib["luaopen_" + name], 1);
      lua.lua_pop(L, 1);
    }
    for (const key of ["dofile", "loadfile"]) {
      lua.lua_pushnil(L);
      lua.lua_setglobal(L, bytes(key));
    }
    lua.lua_pushstring(L, bytes(input));
    lua.lua_setglobal(L, bytes("stdin"));
    lua.lua_pushcfunction(L, () => {
      const n = lua.lua_gettop(L);
      for (let i = 1; i <= n; i++) {
        write((i > 1 ? "\t" : "") + str(lauxlib.luaL_tolstring(L, i)));
        lua.lua_pop(L, 1);
      }
      write("\n");
      return 0;
    });
    lua.lua_setglobal(L, bytes("print"));
    if (lauxlib.luaL_dostring(L, bytes(source)) !== lua.LUA_OK) {
      const err = lua.lua_tostring(L, -1);
      throw Error(err ? str(err) : "Lua 运行失败");
    }
    return {};
  } finally { lua.lua_close(L); }
});
