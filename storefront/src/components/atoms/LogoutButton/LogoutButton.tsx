"use client"
import { signout } from "@/lib/data/customer"
import { signOutPushToken, withSessionLock } from "@/lib/helpers/session-lock"
import { cn } from "@/lib/utils"

type LogoutButtonProps = {
  unstyled?: boolean
} & React.ButtonHTMLAttributes<HTMLButtonElement>

export const LogoutButton: React.FC<LogoutButtonProps> = ({
  unstyled,
  className,
  children,
}) => {
  const handleLogout = async () => {
    // With the member portal's flag on: under the cross-tab session lock, so
    // a session refresh on its way in another tab lands before this is sent,
    // and with this device's push token, so a seller session of the same
    // login that ends with this one stops buzzing this device. With the flag
    // off there is no lock and no token: this is `signout()`, as it was.
    await withSessionLock(() => {
      const pushToken = signOutPushToken()
      return pushToken === undefined ? signout() : signout(pushToken)
    })
  }

  return (
    <button
      onClick={handleLogout}
      className={cn(
        !unstyled && "label-md uppercase px-4 py-3 my-3 md:my-0",
        className
      )}
    >
      {children || "Logout"}
    </button>
  )
}
