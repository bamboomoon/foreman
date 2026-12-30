import type { Agent, Time } from "../model.ts";
import type { Provider } from "../../shared/models.ts";
import type { Entry } from "../sessions/transcript.ts";

/** 编程工具里的一个工作区：一个 git 工作树 */
export interface Place {
  id: string;
  dir: string;
}

export interface ToolSession {
  id: string;
  title: string;
  model: string;
  /** 后台命令和子代理没跑完、在等人批准，都算在跑 */
  running: boolean;
  /** 工具报告的错误 */
  error?: string;
  createdAt: Time;
  updatedAt: Time;
  /** 停下的会话，这个值没变就不用重读记录 */
  version: string;
}

export interface PlaceRequest {
  /** 同一个 key 只建一个，已经建过就返回原来那个 */
  key: string;
  repoDir: string;
  branch: string;
  /** 新分支的起点，如 `origin/main`；不给就检出已有的分支 */
  from?: string;
  title: string;
}

/** 接一个编程工具要做的全部事情。不懂单子和流程，也不自己存东西。 */
export interface Tool {
  /** 有哪些模型可选 */
  models(): Promise<Provider[]>;
  /** 点开后直接跳到这个会话的地址；工具做不到就只打开工具 */
  link(session: string): string;
  /** 所有没归档的工作区，不分项目 */
  places(): Promise<Place[]>;
  open(request: PlaceRequest): Promise<Place>;
  /** 删掉工作树，会话记录留着。有未提交的内容时必须报错，不能强删 */
  archive(place: string): Promise<void>;
  /** 工作区里的全部可续接会话（含人开的与休眠态，具体是否包含归档态视工具能力而定），不包括子代理 */
  sessions(place: string): Promise<ToolSession[]>;
  /** 完整的会话记录，按时间排。消息要带上发送时给的编号 */
  entries(session: string): Promise<Entry[]>;
  /** 开会话并发出第一条消息，返回会话编号 */
  start(place: string, launch: { id: string; agent: Agent; title: string; text: string }): Promise<string>;
  send(session: string, id: string, text: string): Promise<void>;
  /** 连同后台命令和子代理一起停 */
  stop(session: string): Promise<void>;
}
