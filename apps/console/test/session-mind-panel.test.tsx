// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@ludensagent/console/api/client";
import { createAuthStore } from "@ludensagent/console/auth/store";
import { ConsoleProvider } from "@ludensagent/console/console-context";
import { SessionMindPanel } from "@ludensagent/console/pages/session-mind-panel";
import { createStreamStore } from "@ludensagent/console/stream/store";
import { affectStatusSample } from "./api-samples";

const dimensions = [
  ["精力 (energy)", "专注耐力：停滞、高频失败或重大受挫时消耗，平稳推进、休整或切出卡关阶段时恢复", 0.85],
  ["无聊 (boredom)", "重复动作、等待或长期无进展时上升，切换新方向或完成阶段时回落", 0.25],
  ["烦躁 (frustration)", "连续失败、受挫或停滞时累积，推进进展或切换阶段后逐步释放", 0.15],
  ["满足 (satisfaction)", "完成检查项、实质阶段或里程碑时提升，并维持一段正向余温", 0.5],
  ["好奇 (curiosity)", "遇到新发现或新里程碑时提升（带冷却防刷屏），随后自然回归基线", 0.7],
] as const;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function renderAffect(affectEnabled: boolean) {
  const api = createApiClient();
  const services = {
    api,
    auth: createAuthStore(),
    stream: createStreamStore({ issueTicket: api.issueStreamTicket }),
    setStreamSession: () => undefined,
  };
  act(() => {
    root.render(
      <ConsoleProvider services={services}>
        <SessionMindPanel
          sessionKey="alpha"
          affectEnabled={affectEnabled}
          affect={affectStatusSample}
          affectLoading={false}
          affectError={undefined}
          agenda={[]}
          agendaLoading={false}
          agendaError={undefined}
          workspaces={[]}
          workspaceLoading={false}
          workspaceError={undefined}
          onRefresh={() => undefined}
          onAffectUpdated={() => undefined}
        />
      </ConsoleProvider>
    );
  });

  const section = container.querySelector('section[aria-label="情绪状态与调节"]');
  expect(section).not.toBeNull();
  return section!;
}

describe("SessionMindPanel affect", () => {
  it("shows game-agnostic descriptions and labeled controls for all five dimensions", () => {
    const section = renderAffect(true);
    const form = section.querySelector('form[aria-label="控制台情绪数值调节"]');
    expect(form).not.toBeNull();
    const descriptions = Array.from(form!.querySelectorAll("small"), (node) => node.textContent);

    for (const [label, description, value] of dimensions) {
      const field = form!.querySelector<HTMLInputElement>(`input[type="number"][aria-label="${label}"]`);
      const slider = form!.querySelector<HTMLInputElement>(`input[type="range"][aria-label="${label}滑块"]`);
      expect(field?.labels?.[0]?.textContent, label).toBe(label);
      expect(descriptions, label).toContain(description);
      expect(field?.valueAsNumber, label).toBe(value);
      expect(slider?.valueAsNumber, label).toBe(value);
      expect(field?.disabled, label).toBe(false);
      expect(slider?.disabled, label).toBe(false);
    }
  });

  it("shows the disabled empty state even when an affect snapshot is present", () => {
    const section = renderAffect(false);

    expect(section.textContent).toContain("当前 Session 未启用情绪认知模块");
    expect(section.querySelector("form")).toBeNull();
  });
});
