# Local speech assets

- whisper.cpp v1.8.3 Windows CPU x64 official release archive: https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.3/whisper-bin-x64.zip
- Archive SHA-256 (also GitHub API release asset digest): `d824b1e37599f882b396e73f1ee0bfd5d0529f700314c48311dcbd00b803321d`
- Extract only Release/{whisper-cli.exe,whisper.dll,ggml.dll,ggml-base.dll,ggml-cpu.dll}.
- Multilingual OpenAI Whisper base model (not base.en): https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin
- Silero v6.2.0 voice activity model in whisper.cpp format: https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin

Verify the exact files against SHA256SUMS. The models and binary run wholly locally. The bundled files are never downloaded at runtime. The one optional runtime download is not part of this payload: Whisper large-v3-turbo (`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin`, 574041195 bytes, SHA-256 `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2`), started by the user, pinned in `app/whisper-models.mjs` and saved in the user profile (`models\whisper`). The Windows binary imports the Microsoft Visual C++ v14 x64 runtime (including OpenMP). If missing, use Microsoft's official installer: https://aka.ms/vc14/vc_redist.x64.exe.

Sources and licenses: https://github.com/ggml-org/whisper.cpp/tree/v1.8.3, https://github.com/openai/whisper, https://github.com/snakers4/silero-vad.
