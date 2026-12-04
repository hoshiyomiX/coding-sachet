package id.codingsachet.mobile.runtime

/** Engine choices exposed in Settings and their protocol feature gates. */
object EngineVersions {
    const val DEFAULT = "2.4.2"
    const val CURRENT = "2.4.2"
    const val LEGACY = "1.19.6"
    val SUPPORTED = listOf(CURRENT, LEGACY)

    fun isSupported(version: String): Boolean = version in SUPPORTED

    fun supportsSampling(version: String): Boolean = version == CURRENT

    fun compatibilityError(version: String, requiresResponses: Boolean): String? =
        if (requiresResponses && version != CURRENT) {
            "XingChi memerlukan OpenCode 2.4.2 (Responses API); engine $version belum mendukungnya."
        } else null
}
