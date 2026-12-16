// Optional integration harness. Compile with native/Decoder.cs; do not ship an exe.
public static class DecoderTest
{
    public static void Main(string[] args) {
        GlideDecoder.Run(args[0]);
    }
}
