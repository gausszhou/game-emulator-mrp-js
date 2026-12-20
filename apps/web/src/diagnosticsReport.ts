/**
 * MRP 模拟器 —— 可复制的诊断报告格式化。
 *
 * 本文件是自由软件：你可以依照自由软件基金会发布的 GNU 通用公共许可证
 *（第 2 版或你选择的任何更新版本）条款重新分发和/或修改它。
 * 本程序按“现状”分发，不附带任何担保；详见 LICENSE。
 *
 * 把 `SessionDiagnostics`（故障、寄存器快照、最近 API 调用、堆泄漏、Socket 等）
 * 转成纯文本报告，供界面「复制诊断报告」与错误提示使用；不包含任何浏览器 API。
 */

import type {
  SessionDiagnostics,
  SessionFault,
} from "@gausszhou/mrp";
import { formatApiTraceReport } from "@gausszhou/mrp";

function hex(value: number): string {
  return `0x${(value >>> 0).toString(16).padStart(8, "0")}`;
}

function formatFaultLines(fault: SessionFault): string[] {
  const lines = [
    `故障类型: ${fault.kind}`,
    `故障代码: ${fault.codeName}`,
    `故障位置: pc=${hex(fault.pc)}${fault.mode ? ` mode=${fault.mode}` : ""}`,
    `故障信息: ${fault.message}`,
  ];
  return lines;
}

/** 生成可复制到 issue / 聊天中的纯文本诊断报告。 */
export function formatDiagnosticsReport(diagnostics: SessionDiagnostics): string {
  const lines: string[] = [
    "=== MRP 模拟器诊断报告 ===",
    `状态: ${diagnostics.state}`,
    `帧数: ${diagnostics.frameCount}`,
    `是否退出: ${diagnostics.exited ? "是" : "否"}`,
    `退出码: ${diagnostics.exitCode === undefined ? "(无)" : diagnostics.exitCode}`,
    `主程序: ${diagnostics.modules.main ?? "(无)"}`,
    `扩展模块: ${diagnostics.modules.extensions.length > 0 ? diagnostics.modules.extensions.join(", ") : "(无)"}`,
    `待触发定时器: ${diagnostics.timersPending}`,
    `Socket 数量: ${diagnostics.sockets.length}`,
    "",
  ];

  if (diagnostics.lua !== undefined) {
    lines.push(
      "--- Lua / 真实 ABI ---",
      `Lua 指令: ${diagnostics.lua.vmInstructions}`,
      `真实扩展加载: ${diagnostics.lua.extensionImageLoads}`,
      `真实扩展调用: ${diagnostics.lua.extensionGuestCalls}`,
      `扩展定时器: ${diagnostics.lua.extensionTimerRunning ? "运行" : "停止"}`,
      `Lua 固件定时器: ${diagnostics.lua.firmwareTimerRunning ? "运行" : "停止"}`,
      ...(diagnostics.lua.registeredPointerBytes !== undefined
        ? [`已登记指针字节: ${diagnostics.lua.registeredPointerBytes}`]
        : []),
      "",
    );
    const output = diagnostics.lua.printedOutput;
    if (output.length > 0) {
      lines.push("--- 扩展输出 ---");
      for (const line of output.slice(0, 50)) lines.push(line);
      if (output.length > 50) lines.push(`...（其余 ${output.length - 50} 行已省略）`);
      lines.push("");
    }
  }

  if (diagnostics.fault !== undefined) {
    lines.push("--- 故障 ---", ...formatFaultLines(diagnostics.fault), "");
  } else {
    lines.push("--- 故障 ---", "(无)", "");
  }

  const snapshot = diagnostics.snapshot;
  lines.push(
    "--- 寄存器快照 ---",
    `pc=${hex(snapshot.pc)} mode=${snapshot.mode} lr=${hex(snapshot.lr)} sp=${hex(snapshot.sp)} cpsr=${hex(snapshot.cpsr)}`,
    `r0=${hex(snapshot.r0)} r1=${hex(snapshot.r1)} r2=${hex(snapshot.r2)} r3=${hex(snapshot.r3)}`,
    `r4=${hex(snapshot.r4)} r5=${hex(snapshot.r5)} r6=${hex(snapshot.r6)} r7=${hex(snapshot.r7)}`,
    `r8=${hex(snapshot.r8)} r9=${hex(snapshot.r9)} r10=${hex(snapshot.r10)} r11=${hex(snapshot.r11)} r12=${hex(snapshot.r12)}`,
    "",
  );

  lines.push(`--- 最近 API 调用（${diagnostics.recentCalls.length} 条，旧→新）---`);
  if (diagnostics.recentCalls.length === 0) {
    lines.push("(无)");
  } else {
    for (const call of diagnostics.recentCalls) {
      const args = call.args.map((value) => hex(value)).join(", ");
      const outcome =
        call.error !== undefined
          ? `error=${call.error}`
          : call.result !== undefined
            ? `-> ${hex(call.result)}`
            : "-> (void)";
      lines.push(
        `#${call.sequence} ${call.name ?? "UNKNOWN"}(${args}) ${outcome}`,
      );
    }
  }
  lines.push("");

  lines.push("--- API 黑盒追踪（聚合）---");
  lines.push(formatApiTraceReport(diagnostics.apiTrace));
  lines.push("");

  lines.push(
    `--- 疑似调用栈（栈上指向代码段的返回地址，${diagnostics.guestCallStack.length} 个）---`,
  );
  if (diagnostics.guestCallStack.length === 0) {
    lines.push("(无)");
  } else {
    lines.push(...diagnostics.guestCallStack.map((address) => hex(address)));
  }
  lines.push("");

  lines.push(`--- 堆泄漏（${diagnostics.heapLeaks.length} 块）---`);
  if (diagnostics.heapLeaks.length === 0) {
    lines.push("(无)");
  } else {
    for (const block of diagnostics.heapLeaks) {
      lines.push(
        `ptr=${hex(block.payloadAddress)} size=${block.payloadSize} block=${hex(block.blockAddress)} total=${block.blockSize}`,
      );
    }
  }
  lines.push("");

  lines.push(`--- Socket（${diagnostics.sockets.length} 个）---`);
  if (diagnostics.sockets.length === 0) {
    lines.push("(无)");
  } else {
    for (const socket of diagnostics.sockets) {
      lines.push(
        `#${socket.id} type=${socket.type} state=${socket.state} remote=${hex(socket.remoteIp)}:${socket.remotePort} rx=${socket.rxAvailable} tx=${socket.txAvailable} err=${socket.lastError}`,
      );
    }
  }
  return lines.join("\n");
}
