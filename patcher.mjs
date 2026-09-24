import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createPackage, extractAll, getRawHeader } from "@electron/asar";

const MAIN_MARKER = "YM_GLOBAL_RATING_PATCH_MAIN_V1";
const RENDERER_MARKER = "YM_GLOBAL_RATING_PATCH_RENDERER_V1";

const [sourceArg, outputArg, sourceExeArg, outputExeArg] = process.argv.slice(2);
if (!sourceArg || !outputArg || !sourceExeArg || !outputExeArg) {
  console.error("Usage: node patcher.mjs <source-app.asar> <patched-app.asar> <source-exe> <patched-exe>");
  process.exit(64);
}

const sourceAsar = path.resolve(sourceArg);
const outputAsar = path.resolve(outputArg);
const sourceExe = path.resolve(sourceExeArg);
const outputExe = path.resolve(outputExeArg);
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ym-global-rating-"));
const extracted = path.join(tempRoot, "app");
const verifyDir = path.join(tempRoot, "verify");

const hashFile = async (file) => {
  const hash = crypto.createHash("sha256");
  hash.update(await fs.readFile(file));
  return hash.digest("hex");
};

const hashAsarHeader = (file) => {
  const { headerString } = getRawHeader(file);
  return crypto.createHash("sha256").update(headerString).digest("hex");
};

const locateIntegrityData = (buffer) => {
  const marker = Buffer.from('"file":"resources\\\\app.asar"', "utf8");
  const markerIndex = buffer.indexOf(marker);
  if (markerIndex < 0) throw new Error("В EXE не найдено integrity-описание resources\\app.asar.");
  const start = buffer.lastIndexOf(Buffer.from("[", "utf8"), markerIndex);
  const end = buffer.indexOf(Buffer.from("]", "utf8"), markerIndex + marker.length);
  if (start < 0 || end < 0) throw new Error("В EXE повреждено integrity-описание app.asar.");
  const jsonBuffer = buffer.subarray(start, end + 1);
  const entries = JSON.parse(jsonBuffer.toString("utf8"));
  const entry = entries.find(
    (item) => item && typeof item.file === "string" && item.file.replace(/\\\\/g, "\\").toLowerCase() === "resources\\app.asar",
  );
  if (!entry) throw new Error("В EXE отсутствует integrity-запись resources\\app.asar.");
  return { start, jsonBuffer, entries, entry };
};

const patchExecutableIntegrity = async (oldHeaderHash, newHeaderHash) => {
  const exe = await fs.readFile(sourceExe);
  const located = locateIntegrityData(exe);
  if (located.entry.value !== oldHeaderHash) {
    throw new Error(`Integrity-хэш EXE не соответствует исходному app.asar (${located.entry.value} != ${oldHeaderHash}).`);
  }
  located.entry.value = newHeaderHash;
  const replacement = Buffer.from(JSON.stringify(located.entries), "utf8");
  if (replacement.length !== located.jsonBuffer.length) {
    throw new Error("После обновления изменилась длина integrity-описания EXE.");
  }
  replacement.copy(exe, located.start);
  await fs.writeFile(outputExe, exe);
  const verified = locateIntegrityData(await fs.readFile(outputExe));
  if (verified.entry.value !== newHeaderHash) throw new Error("Проверка integrity-хэша в собранном EXE не пройдена.");
};

const listFiles = async (dir) => {
  const result = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...(await listFiles(fullPath)));
    else result.push(fullPath);
  }
  return result;
};

const patchMain = async (mainPath) => {
  let source = await fs.readFile(mainPath, "utf8");
  if (source.includes(MAIN_MARKER)) return false;

  const anchor = "Logger.setupLogger();";
  const callAnchor = "const window = await createWindow();";
  if (!source.includes(anchor) || !source.includes(callAnchor)) {
    throw new Error("Не найдены опорные точки основного процесса. Версия клиента изменилась; app.asar не будет заменён.");
  }

  const injection = `/* ${MAIN_MARKER} */
const ymGlobalRatingDefaults = { LIKE: "Ctrl+Alt+L", DISLIKE: "Ctrl+Alt+D" };
const setupYmGlobalRatingShortcuts = (window) => {
  const saved = store.get("globalShortcuts");
  const shortcuts = saved && typeof saved === "object"
    ? { ...ymGlobalRatingDefaults, ...saved }
    : ymGlobalRatingDefaults;
  for (const action of ["LIKE", "DISLIKE"]) {
    const accelerator = shortcuts[action];
    if (typeof accelerator !== "string" || accelerator.length === 0) continue;
    try {
      const registered = electron.globalShortcut.register(accelerator, () => sendPlayerAction(window, action));
      if (!registered) eventsLogger.warn("Global rating hotkey was not registered", action, accelerator);
    } catch (error) {
      eventsLogger.error("Global rating hotkey registration failed", action, accelerator, error);
    }
  }
};
`;

  source = source.replace(anchor, injection + anchor);
  source = source.replace(callAnchor, `${callAnchor}\n  setupYmGlobalRatingShortcuts(window);`);
  await fs.writeFile(mainPath, source, "utf8");
  return true;
};

const patchRenderer = async (appDir) => {
  const chunksRoot = path.join(appDir, "app", "_next", "static", "chunks", "app");
  const candidates = (await listFiles(chunksRoot)).filter((file) => file.endsWith(".js"));
  let alreadyPatched = false;

  for (const file of candidates) {
    let source = await fs.readFile(file, "utf8");
    if (source.includes(RENDERER_MARKER)) {
      alreadyPatched = true;
      continue;
    }

    const desktopActionPattern = /\((?<playback>[A-Za-z_$][\w$]*)=>\{let (?<callback>[A-Za-z_$][\w$]*)=\(0,(?<react>[A-Za-z_$][\w$]*)\.useCallback\)\((?<action>[A-Za-z_$][\w$]*)=>\{switch\(\k<action>\)\{case (?<actions>[A-Za-z_$][\w$]*)\.PLAY:case \k<actions>\.PAUSE:null==\k<playback>\|\|\k<playback>\.togglePause\(\);break;case \k<actions>\.MOVE_BACKWARD:null==\k<playback>\|\|\k<playback>\.moveBackward\(\);break;case \k<actions>\.MOVE_FORWARD:null==\k<playback>\|\|\k<playback>\.moveForward\(\)\}\},\[\k<playback>\]\);\(0,\k<react>\.useEffect\)\(\(\)=>\{var [A-Za-z_$][\w$]*;return null==\([A-Za-z_$][\w$]*=window\.musicDesktop\)\?void 0:[A-Za-z_$][\w$]*\.player\.onAction\(\k<callback>\)\},\[\k<callback>\]\)\}\)\((?<sonata>[A-Za-z_$][\w$]*)\)/;
    const desktopActionMatch = desktopActionPattern.exec(source);
    if (desktopActionMatch) {
      const prefix = source.slice(Math.max(0, desktopActionMatch.index - 40000), desktopActionMatch.index);
      const stateHookPattern = /sonataState:[A-Za-z_$][\w$]*[^}]*\}=\(0,([A-Za-z_$][\w$]*)\.g\)\(\)/g;
      let stateHookMatch;
      let stateHook;
      while ((stateHookMatch = stateHookPattern.exec(prefix))) stateHook = stateHookMatch[1];
      if (!stateHook) {
        throw new Error("Найден обработчик desktop player.onAction, но не найдено состояние текущего трека. app.asar не будет заменён.");
      }

      const { playback, callback, react, action, actions, sonata } = desktopActionMatch.groups;
      const replacement = `(${playback}=>{let{sonataState:ymState}=(0,${stateHook}.g)(),${callback}=(0,${react}.useCallback)(async ${action}=>{/* ${RENDERER_MARKER} */switch(${action}){case ${actions}.PLAY:case ${actions}.PAUSE:null==${playback}||${playback}.togglePause();break;case ${actions}.MOVE_BACKWARD:null==${playback}||${playback}.moveBackward();break;case ${actions}.MOVE_FORWARD:null==${playback}||${playback}.moveForward();break;case"LIKE":{let ymMeta=ymState.entityMeta;ymMeta&&!ymMeta.isLiked&&await ymMeta.toggleLike?.();break}case"DISLIKE":{let ymMeta=ymState.entityMeta;ymMeta&&!ymMeta.isDisliked&&await ymMeta.toggleDislike?.();ymMeta&&ymMeta.id===${playback}?.state?.queueState?.currentEntity?.value?.entity?.data?.meta?.id&&${playback}.moveForward();break}}},[${playback},ymState.entityMeta]);(0,${react}.useEffect)(()=>{var e;return null==(e=window.musicDesktop)?void 0:e.player.onAction(${callback})},[${callback}])})(${sonata})`;
      source = source.slice(0, desktopActionMatch.index) + replacement + source.slice(desktopActionMatch.index + desktopActionMatch[0].length);
      await fs.writeFile(file, source, "utf8");
      return true;
    }

    if (!source.includes("PLAYER_ACTION") || !source.includes('case"MOVE_FORWARD"')) continue;

    const handlerPattern = /\(([A-Za-z_$][\w$]*)=>\{let ([A-Za-z_$][\w$]*)=\(0,([A-Za-z_$][\w$]*)\.useCallback\)\(\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)\)=>\{switch\(\5\)\{case"PLAY":case"PAUSE":null==\1\|\|\1\.togglePause\(\);break;case"MOVE_BACKWARD":null==\1\|\|\1\.moveBackward\(\);break;case"MOVE_FORWARD":null==\1\|\|\1\.moveForward\(\)\}\},\[\1\]\);/;
    const match = handlerPattern.exec(source);
    if (!match) continue;

    const prefix = source.slice(Math.max(0, match.index - 30000), match.index);
    const statePattern = /sonataState:([A-Za-z_$][\w$]*)/g;
    let stateMatch;
    let sonataState;
    while ((stateMatch = statePattern.exec(prefix))) sonataState = stateMatch[1];
    if (!sonataState) {
      throw new Error("Найден IPC-обработчик, но не найдено состояние текущего трека. app.asar не будет заменён.");
    }

    const [, playback, callback, react, eventArg, actionArg] = match;
    const replacement = `(${playback}=>{let ${callback}=(0,${react}.useCallback)(async(${eventArg},${actionArg})=>{/* ${RENDERER_MARKER} */let ymMeta=${sonataState}.entityMeta;if(!ymMeta)return;switch(${actionArg}){case"PLAY":case"PAUSE":null==${playback}||${playback}.togglePause();break;case"MOVE_BACKWARD":null==${playback}||${playback}.moveBackward();break;case"MOVE_FORWARD":null==${playback}||${playback}.moveForward();break;case"LIKE":ymMeta.isLiked||await ymMeta.toggleLike?.();break;case"DISLIKE":ymMeta.isDisliked||await ymMeta.toggleDislike?.();ymMeta.id===${playback}?.state?.queueState?.currentEntity?.value?.entity?.data?.meta?.id&&${playback}.moveForward()}},[${playback},${sonataState}.entityMeta]);`;
    source = source.slice(0, match.index) + replacement + source.slice(match.index + match[0].length);
    await fs.writeFile(file, source, "utf8");
    return true;
  }

  if (alreadyPatched) return false;
  throw new Error("Не найден совместимый обработчик PLAYER_ACTION. Версия клиента изменилась; app.asar не будет заменён.");
};

try {
  await extractAll(sourceAsar, extracted);
  const packageJson = JSON.parse(await fs.readFile(path.join(extracted, "package.json"), "utf8"));
  const mainPath = path.join(extracted, packageJson.main || "index.js");

  const mainChanged = await patchMain(mainPath);
  const rendererChanged = await patchRenderer(extracted);
  if (!mainChanged && !rendererChanged) {
    console.log(JSON.stringify({ status: "already-patched", version: packageJson.version }));
    process.exitCode = 2;
  } else if (mainChanged !== rendererChanged) {
    throw new Error("Обнаружен частично применённый патч. Исходный app.asar оставлен без изменений.");
  } else {
    await fs.mkdir(path.dirname(outputAsar), { recursive: true });
    await createPackage(extracted, outputAsar);

    await extractAll(outputAsar, verifyDir);
    const verifiedMain = await fs.readFile(path.join(verifyDir, packageJson.main || "index.js"), "utf8");
    const verifiedRendererFiles = await listFiles(path.join(verifyDir, "app", "_next", "static", "chunks", "app"));
    const rendererVerified = await Promise.all(
      verifiedRendererFiles.filter((file) => file.endsWith(".js")).map((file) => fs.readFile(file, "utf8")),
    ).then((files) => files.some((text) => text.includes(RENDERER_MARKER)));
    if (!verifiedMain.includes(MAIN_MARKER) || !rendererVerified) {
      throw new Error("Проверка собранного app.asar не пройдена.");
    }

    const sourceHeaderSha256 = hashAsarHeader(sourceAsar);
    const outputHeaderSha256 = hashAsarHeader(outputAsar);
    await patchExecutableIntegrity(sourceHeaderSha256, outputHeaderSha256);

    console.log(JSON.stringify({
      status: "patched",
      version: packageJson.version,
      sourceSha256: await hashFile(sourceAsar),
      outputSha256: await hashFile(outputAsar),
      sourceExeSha256: await hashFile(sourceExe),
      outputExeSha256: await hashFile(outputExe),
      sourceHeaderSha256,
      outputHeaderSha256,
    }));
  }
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true });
}
