"use client"

import { useMatrixChat } from "@/providers/MatrixChatProvider"

/**
 * The messages destination's live line: how many are unread, from the chat
 * connection the account pages already keep (`MatrixChatProvider`). Where
 * chat is not set up for this account or not connected yet, it says what the
 * destination is for rather than "no unread messages", which it cannot know.
 */
export const MessagesSummary = () => {
  const { isConfigured, unreadCount, connectionState } = useMatrixChat()
  if (!isConfigured || connectionState !== "connected") {
    return <p className="label-md text-secondary">Your conversations with sellers.</p>
  }
  return (
    <p className="label-md text-secondary">
      {unreadCount > 0 ? `${unreadCount} unread message${unreadCount === 1 ? "" : "s"}.` : "No unread messages."}
    </p>
  )
}
