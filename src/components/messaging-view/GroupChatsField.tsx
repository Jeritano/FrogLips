import { Field } from "./Field";

/** Whether the bot also answers in group chats. */
export function GroupChatsField({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <>
      <div className="msg-section">Group chats</div>
      <Field
        name="Answer in group chats"
        desc={
          <>
            Off by default: allowed senders are answered only in
            chats Froglips counts as direct messages. When on, the
            bot also answers an allowed sender in a group, but only
            when they @mention it, and{" "}
            <strong>everyone in that room can read the reply</strong>,
            which may quote your local files. Turning it off stops
            work already waiting or running from chats Froglips
            counts as group chats, and their replies are not sent.
          </>
        }
      >
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => onChange(e.target.checked)}
          data-testid="messaging-groups"
        />
      </Field>
    </>
  );
}
