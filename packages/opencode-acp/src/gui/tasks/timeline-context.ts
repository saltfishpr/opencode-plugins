import type { AcpState } from "../store/acp-state";
import type { SessionTarget } from "../types";

export interface TimelineRenderServices {
  readonly I18n: I18nService;
  readonly Images: ImagesService;
  readonly Links: LinksService;
}

export interface TimelineRenderContext extends TimelineRenderServices {
  readonly view: View;
  readonly state: AcpState;
  readonly target: SessionTarget;
  readonly taskScope: string;
}
