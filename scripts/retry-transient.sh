#!/usr/bin/env bash
# 发版链路上的瞬时故障重试：被 .github/workflows/release.yml 的步骤 `source`
# 进来用，不单独执行，也不进 npm 包（assert-pack 会把 scripts/ 拦在包外）。
#
# 由来：2026-12-11 发 v0.2.6 时，`gh release create` 收到 GitHub 的
# `504 Gateway Timeout`，整轮 release 变红——同一提交的 ci 全绿，代码没有问题，
# 重跑一次就补完了。这类失败没必要让人盯着一片红再点一次重跑。
#
# 只重试**看起来是瞬时**的失败（见下面的措辞表）：5xx、超时、连接被重置、限流。
# 确定性的错误——404 页面不存在、401 凭据、422 校验失败——立刻返回原退出码：
# 谁调用谁按原有语义处理，不要为一个不会变的结果再等 10 秒。
#
# 用法：
#   . scripts/retry-transient.sh
#   retry_transient gh release view "v1.2.3"
#
# 约束：
#   - 只用于「读」或「幂等」的命令。会写的命令（gh release create）调用方还得
#     自己兜住「写成功了但响应丢了」：见 release.yml 的 GitHub Release 步骤。
#   - 默认 3 次尝试、间隔 2s / 8s；RETRY_ATTEMPTS 与 RETRY_DELAYS（空格分隔的
#     间隔序列）可覆盖，单测靠它们把等待压成 0。写错了退回默认值，不会失控。
#   - 不吞输出：成功的尝试按原样分出 stdout / stderr；失败的尝试一律转 stderr，
#     免得 `$( )` 或管道里的返回值被错误信息污染。

# 「可能再试一次就好」的指纹。GitHub 的 5xx 常常回一页写着 Unicorn 的 HTML，
# 而 git / npm / gh 三层各说各的措辞，所以按措辞匹配，不按退出码。
RETRY_TRANSIENT_MATCHES=(
  # 网关与 API 的 5xx
  'HTTP 5[0-9][0-9]'
  'status code:? 5[0-9][0-9]'
  'Gateway Timeout'
  'Bad Gateway'
  'Service Unavailable'
  'Internal Server Error'
  'Unicorn'
  # 限流
  'HTTP 429'
  '429 Too Many Requests'
  'rate limit'
  'abuse detection'
  # 连接被掐断 / 超时：gh 与 npm 的措辞
  'timed out'
  'timeout'
  'deadline exceeded'
  'connection reset'
  'connection refused'
  'socket hang up'
  'GOAWAY'
  'http2: '
  'ECONNRESET'
  'ETIMEDOUT'
  'EAI_AGAIN'
  'E5[0-9][0-9]'
  # 网络错误里的 EOF 形状。不含「脚本自己写坏了」的
  # `unexpected EOF while looking for matching`，那不是瞬时故障。
  'unexpected EOF$'
  ': EOF$'
  'EOF while reading'
  # git 自己的措辞：它的 HTTP 后端撞上 5xx 时只报这一句，不带状态码
  'The requested URL returned error: 5[0-9][0-9]'
  'RPC failed'
  'early EOF'
  'the remote end hung up'
)

_retry_join_alternatives() {
  local out='' part
  for part in "$@"; do
    out="${out:+$out|}${part}"
  done
  printf '%s' "$out"
}

RETRY_TRANSIENT_PATTERN=$(_retry_join_alternatives "${RETRY_TRANSIENT_MATCHES[@]}")

_retry_is_transient() {
  grep -Eqi -- "$RETRY_TRANSIENT_PATTERN" "$@"
}

# 尝试次数：默认 3；非法值（含空、非数字、0）退回 3，避免比较运算把循环放开。
_retry_attempts() {
  local max=${RETRY_ATTEMPTS:-3}
  case $max in
    '' | *[!0-9]*) max=3 ;;
  esac
  [ "$max" -ge 1 ] || max=3
  printf '%s' "$max"
}

# 第 $1 次失败后等多久：取 $2（空格分隔的间隔序列）的第 $1 个，用完就重复最后一个。
_retry_delay() {
  local -a delays
  local index=$1 count delay
  read -r -a delays <<<"${2:-}"
  count=${#delays[@]}
  if [ "$count" -eq 0 ]; then
    printf '%s' 2
    return 0
  fi
  [ "$index" -le "$count" ] || index=$count
  delay=${delays[$((index - 1))]}
  case $delay in
    '' | *[!0-9.]*) delay=2 ;;
  esac
  printf '%s' "$delay"
}

# 跑一条命令；失败且看起来是瞬时故障时退避重来。退出码是最后一次尝试的。
retry_transient() {
  local attempt=1 max outf errf rc delay
  max=$(_retry_attempts)
  while :; do
    if ! outf=$(mktemp); then
      echo "::error::retry_transient: cannot create a temp file for output" >&2
      return 1
    fi
    if ! errf=$(mktemp); then
      rm -f "$outf"
      echo "::error::retry_transient: cannot create a temp file for errors" >&2
      return 1
    fi
    rc=0
    # 用 `|| rc=$?` 取命令自己的退出码：套在管道或子 shell 里时会拿到别人的。
    "$@" >"$outf" 2>"$errf" || rc=$?
    if [ "$rc" -eq 0 ]; then
      cat "$outf"
      cat "$errf" >&2
      rm -f "$outf" "$errf"
      return 0
    fi
    # 失败的尝试：两路都转 stderr，调用方的 stdout 留给真正成功的那个结果。
    cat "$outf" >&2
    cat "$errf" >&2
    if [ "$attempt" -ge "$max" ] || ! _retry_is_transient "$outf" "$errf"; then
      rm -f "$outf" "$errf"
      return "$rc"
    fi
    delay=$(_retry_delay "$attempt" "${RETRY_DELAYS:-2 8}")
    # 只打印命令名：参数里可能带 token（REMOTE 就带着），不要整串打出来。
    echo "::warning::$1 failed (exit $rc, attempt $attempt/$max) — retrying in ${delay}s" >&2
    rm -f "$outf" "$errf"
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}
