import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_STREAM_SNAPSHOT_SCHEMA } from '@nebula-link-evo/shared/types/agent-stream';
import ChatPage from './ChatPage.js';
import { useChatStore } from '@/features/chat/store/chat.store.js';
import { useChatStream } from '@/features/chat/hooks/useChatStream.js';
import { apiClient } from '@/shared/api/client.js';
import { queryClient } from '@/shared/query/query-client.js';
import { useSessions } from '@/shared/query/hooks.js';
import { useConfig } from '@/features/config/api/config.queries.js';

vi.mock('@/features/chat/hooks/useChatStream.js', () => ({ useChatStream: vi.fn() }));
vi.mock('@/shared/query/hooks.js', () => ({ useSessions: vi.fn() }));
vi.mock('@/features/config/api/config.queries.js', () => ({ useConfig: vi.fn() }));
vi.mock('@/shared/api/client.js', () => ({
  apiClient: { post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('@/shared/query/query-client.js', () => ({
  queryClient: { invalidateQueries: vi.fn() },
}));
vi.mock('@/features/chat/components/index.js', async () => ({
  ...(await import('@/features/chat/components/SessionSelector.js')),
  MessageList: () => <div>活动列表</div>,
  Composer: ({ onDeleteSession }: { onDeleteSession?: () => void }) => (
    <button type="button" onClick={onDeleteSession}>
      删除当前会话
    </button>
  ),
}));

const occurredAt = '2026-08-27T08:00:00.000Z';

function renderChat(path = '/chat') {
  const router = createMemoryRouter([{ path: '/chat', element: <ChatPage /> }], {
    initialEntries: [path],
  });
  return { ...render(<RouterProvider router={router} />), router };
}

function setStreamState(state: 'streaming' | 'paused' | 'failed') {
  useChatStore.getState().setActivitySnapshot('session-1', {
    schema: AGENT_STREAM_SNAPSHOT_SCHEMA,
    streamId: 'session-1',
    seq: 1,
    state,
    generatedAt: occurredAt,
    turns: [],
  });
}

describe('ChatPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useChatStream).mockReturnValue({
      status: 'live',
      reconnect: vi.fn(),
      disconnect: vi.fn(),
    });
    useChatStore.getState().reset();
    vi.mocked(useSessions).mockReturnValue({
      data: [{ id: 'session-1', title: '主会话', status: 'running' }],
      isFetching: false,
    } as unknown as ReturnType<typeof useSessions>);
    vi.mocked(useConfig).mockReturnValue({
      data: { decision: { provider: 'openai', model: 'gpt-test' } },
    } as unknown as ReturnType<typeof useConfig>);
    vi.mocked(apiClient.post).mockResolvedValue({ session: { id: 'session-2', title: '新会话' } });
    vi.mocked(queryClient.invalidateQueries).mockResolvedValue(undefined);
    vi.stubGlobal('EventSource', class EventSource {});
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    vi.spyOn(window, 'prompt').mockReturnValue(' 新会话 ');
    vi.spyOn(window, 'alert').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('从查询结果归一化会话并仅启动 snapshot-first 活动流', async () => {
    renderChat();

    await waitFor(() => expect(useChatStore.getState().activeSessionId).toBe('session-1'));
    expect(useChatStream).toHaveBeenLastCalledWith({ sessionId: 'session-1', enabled: true });
    expect(screen.getByRole('combobox')).toHaveValue('session-1');
    expect(screen.getByText('活动列表')).toBeInTheDocument();
  });

  it('呈现传输恢复状态且立即重连不发送业务命令', () => {
    const reconnect = vi.fn();
    vi.mocked(useChatStream).mockReturnValue({
      status: 'reconnecting',
      reconnect,
      disconnect: vi.fn(),
    });
    renderChat();
    expect(screen.getByRole('status', { name: '活动连接状态' })).toHaveTextContent('正在恢复活动');
    fireEvent.click(screen.getByRole('button', { name: '立即重连' }));
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('从调用记录选中关联会话，并显式切到已发布的模型', async () => {
    vi.mocked(useSessions).mockReturnValue({
      data: [
        { id: 'other', title: '其他' },
        { id: 'linked', title: '目标', configRevision: 3, status: 'idle' },
      ],
      isFetching: false,
    } as unknown as ReturnType<typeof useSessions>);
    vi.mocked(apiClient.patch).mockResolvedValue({ session: { id: 'linked', configRevision: 4 } });
    renderChat('/chat?sessionId=linked');
    expect(useChatStore.getState().activeSessionId).toBe('linked');
    expect(screen.getByText('配置版本 3')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '查看模型调用' })).toHaveAttribute(
      'href',
      '/calls?sessionId=linked'
    );
    fireEvent.click(screen.getByRole('button', { name: '使用当前发布的决策模型' }));
    expect(apiClient.patch).toHaveBeenCalledWith('/api/v1/chat/sessions/linked/models', {
      decision: { provider: 'openai', model: 'gpt-test' },
    });
    expect(await screen.findByText('会话已切换到配置版本 4')).toBeInTheDocument();
  });

  it('切换会话后刷新仍打开所选会话，保留其他参数且不新增历史记录', async () => {
    vi.mocked(useSessions).mockReturnValue({
      data: [
        { id: 'first', title: '原会话' },
        { id: 'second', title: '目标会话' },
      ],
      isFetching: false,
    } as unknown as ReturnType<typeof useSessions>);
    const { router, unmount } = renderChat('/chat?sessionId=first&keep=1');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'second' } });
    await waitFor(() => expect(useChatStore.getState().activeSessionId).toBe('second'));
    expect(router.state.historyAction).toBe('REPLACE');
    const { search } = router.state.location;
    expect(search).toBe('?sessionId=second&keep=1');

    unmount();
    useChatStore.getState().reset();
    renderChat('/chat' + search);
    expect(screen.getByRole('combobox')).toHaveValue('second');
    expect(useChatStream).toHaveBeenLastCalledWith({ sessionId: 'second', enabled: true });
  });

  it('创建会话时使用决策模型配置并选中新会话', async () => {
    const { router } = renderChat('/chat?sessionId=session-1');
    fireEvent.click(screen.getByTitle('新建会话'));

    await waitFor(() =>
      expect(apiClient.post).toHaveBeenCalledWith('/api/v1/chat/sessions', {
        title: '新会话',
        provider: 'openai',
        model: 'gpt-test',
      })
    );
    await waitFor(() => expect(useChatStore.getState().activeSessionId).toBe('session-2'));
    expect(router.state.location.search).toBe('?sessionId=session-2');
    expect(queryClient.invalidateQueries).toHaveBeenCalled();
  });

  it('没有模型配置或取消提示时不创建会话', () => {
    vi.mocked(useConfig).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useConfig>);
    const { unmount } = renderChat();
    fireEvent.click(screen.getByTitle('新建会话'));
    expect(window.alert).toHaveBeenCalledWith('请先在配置中设置决策模型');
    expect(apiClient.post).not.toHaveBeenCalled();
    unmount();

    vi.mocked(useConfig).mockReturnValue({
      data: { decision: { provider: 'openai', model: 'gpt-test' } },
    } as unknown as ReturnType<typeof useConfig>);
    vi.mocked(window.prompt).mockReturnValue(null);
    renderChat();
    fireEvent.click(screen.getByTitle('新建会话'));
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('提供暂停、恢复、打断、取消和删除控制', async () => {
    const { router } = renderChat('/chat?sessionId=session-1&keep=1');
    await waitFor(() => expect(useChatStore.getState().activeSessionId).toBe('session-1'));
    act(() => setStreamState('streaming'));

    fireEvent.click(screen.getByRole('button', { name: /暂停/ }));
    expect(screen.getByText(/正在暂停/)).toBeInTheDocument();
    await waitFor(() =>
      expect(useChatStore.getState().activityBySession['session-1']?.state).toBe('paused')
    );

    fireEvent.click(screen.getByRole('button', { name: /继续/ }));
    fireEvent.click(screen.getByRole('button', { name: /打断/ }));
    act(() => setStreamState('streaming'));
    fireEvent.click(screen.getByRole('button', { name: /取消/ }));
    fireEvent.click(screen.getByRole('button', { name: '删除当前会话' }));

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(apiClient.delete).toHaveBeenCalledWith('/api/v1/chat/sessions/session-1');
    await waitFor(() => expect(useChatStore.getState().activeSessionId).toBeNull());
    expect(router.state.location.search).toBe('?keep=1');
  });

  it('控制请求失败时保留可恢复界面且不遗留暂停反馈', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('network'));
    vi.mocked(apiClient.delete).mockRejectedValueOnce(new Error('network'));
    const { router } = renderChat('/chat?sessionId=session-1');
    await waitFor(() => expect(useChatStore.getState().activeSessionId).toBe('session-1'));
    act(() => setStreamState('streaming'));
    fireEvent.click(screen.getByRole('button', { name: /暂停/ }));
    await waitFor(() => expect(screen.queryByText(/正在暂停/)).not.toBeInTheDocument());

    act(() => setStreamState('streaming'));
    fireEvent.click(screen.getByRole('button', { name: /打断/ }));
    act(() => setStreamState('paused'));
    fireEvent.click(screen.getByRole('button', { name: /继续/ }));
    act(() => setStreamState('streaming'));
    fireEvent.click(screen.getByRole('button', { name: /取消/ }));
    fireEvent.click(screen.getByRole('button', { name: '删除当前会话' }));
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(await screen.findByText('删除会话失败，请稍后重试')).toBeInTheDocument();
    expect(useChatStore.getState().activeSessionId).toBe('session-1');
    expect(router.state.location.search).toBe('?sessionId=session-1');
  });
});
