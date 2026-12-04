package id.codingsachet.mobile.ui

/** Native call IDs stay unchanged on the wire; UI keys also include the message. */
fun toolIdentity(callId: String, messageId: String?): String =
    if (messageId == null) callId else "${messageId.length}:$messageId$callId"
