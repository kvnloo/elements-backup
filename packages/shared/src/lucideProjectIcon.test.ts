import { expect, it } from "vite-plus/test";
import { lucideProjectSvg } from "./lucideProjectIcon.ts";

it("resolves saved Lucide names and aliases without rendering unknown names", () => {
  expect(lucideProjectSvg("message-square-dashed")).toContain("<path");
  expect(lucideProjectSvg("rocket")).toContain('stroke="currentColor"');
  expect(lucideProjectSvg("alert-circle")).toEqual(lucideProjectSvg("circle-alert"));
  expect(lucideProjectSvg("not-an-icon")).toBeNull();
});
