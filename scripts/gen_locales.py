"""Generate _locales/<lang>/messages.json for the 52 Chrome Web Store locales.

Usage: python3 -I scripts/gen_locales.py .
Fields per locale: extName, extDescription, rateTitle, rateAction, rateDismiss,
cmdRewind, cmdPlayPause, cmdForward, and the player UI strings (p*) from
player_strings.py.
Validates Web Store limits: name <= 75 chars, description <= 132 chars.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from player_strings import PLAYER  # noqa: E402  (player UI strings)

T = {
    "en": ("ChatGPT Read Aloud Controls: Speed, Pause & Download",
           "Pause, skip ±10s, seek, change speed (0.25–3x), adjust volume and download audio for ChatGPT Read Aloud. Free and private.",
           "Enjoying the player?", "Rate it", "Dismiss"),
    "ar": ("ChatGPT القراءة بصوت عالٍ: السرعة والإيقاف المؤقت والتنزيل",
           "إيقاف مؤقت، تخطي ±10 ثوانٍ، شريط تقدم، السرعة (0.25–3x)، الصوت وتنزيل الصوت لميزة القراءة بصوت عالٍ في ChatGPT. مجاني وخاص.",
           "هل أعجبك المشغل؟", "قيّمه", "إغلاق"),
    "am": ("ChatGPT ጮክ ብሎ ማንበብ፦ ፍጥነት፣ ማቆም እና ማውረድ",
           "ለChatGPT ጮክ ብሎ ማንበብ፦ ማቆም፣ ±10 ሰከንድ መዝለል፣ የሂደት አሞሌ፣ ፍጥነት (0.25–3x)፣ የድምፅ መጠን እና ድምፅ ማውረድ። ነፃ እና ግላዊ።",
           "ማጫወቻውን ወደዱት?", "ደረጃ ይስጡ", "ዝጋ"),
    "bg": ("ChatGPT Четене на глас: скорост, пауза и изтегляне",
           "Пауза, превъртане ±10 с, лента за напредък, скорост (0.25–3x), сила на звука и изтегляне на аудио за четене на глас в ChatGPT.",
           "Харесва ли ви плейърът?", "Оценете", "Затвори"),
    "bn": ("ChatGPT জোরে পড়া: গতি, বিরতি ও ডাউনলোড",
           "ChatGPT-এর জোরে পড়ার জন্য বিরতি, ±10 সেকেন্ড স্কিপ, সিক বার, গতি (0.25–3x), ভলিউম ও অডিও ডাউনলোড। বিনামূল্যে ও ব্যক্তিগত।",
           "প্লেয়ারটি ভালো লাগছে?", "রেটিং দিন", "বন্ধ করুন"),
    "ca": ("ChatGPT Lectura en veu alta: velocitat, pausa i baixada",
           "Pausa, salt de ±10 s, barra de progrés, velocitat (0.25–3x), volum i baixada d'àudio per a la lectura en veu alta de ChatGPT.",
           "T'agrada el reproductor?", "Valora'l", "Tanca"),
    "cs": ("ChatGPT Předčítání: rychlost, pauza a stažení",
           "Pauza, přeskočení ±10 s, posuvník, rychlost (0.25–3x), hlasitost a stažení zvuku pro předčítání v ChatGPT. Zdarma a soukromě.",
           "Líbí se vám přehrávač?", "Ohodnotit", "Zavřít"),
    "da": ("ChatGPT Læs højt: hastighed, pause og download",
           "Pause, spring ±10 s, søgebjælke, hastighed (0.25–3x), lydstyrke og download af lyd til ChatGPT's Læs højt. Gratis og privat.",
           "Kan du lide afspilleren?", "Bedøm den", "Luk"),
    "de": ("ChatGPT Vorlesen: Tempo, Pause & Download",
           "Pause, ±10 s springen, Fortschrittsleiste, Tempo (0.25–3x), Lautstärke und Audio-Download für ChatGPTs Vorlesen. Kostenlos & privat.",
           "Gefällt dir der Player?", "Bewerten", "Schließen"),
    "el": ("ChatGPT Ανάγνωση φωναχτά: ταχύτητα, παύση και λήψη",
           "Παύση, μεταπήδηση ±10 δ, γραμμή προόδου, ταχύτητα (0.25–3x), ένταση και λήψη ήχου για την ανάγνωση φωναχτά του ChatGPT. Δωρεάν.",
           "Σας αρέσει η εφαρμογή;", "Βαθμολογήστε", "Κλείσιμο"),
    "es": ("ChatGPT Leer en voz alta: velocidad, pausa y descarga",
           "Pausa, salta ±10 s, barra de progreso, velocidad (0.25–3x), volumen y descarga de audio para Leer en voz alta de ChatGPT. Gratis.",
           "¿Te gusta el reproductor?", "Valóralo", "Cerrar"),
    "et": ("ChatGPT Ettelugemine: kiirus, paus ja allalaadimine",
           "Paus, ±10 s hüpe, edenemisriba, kiirus (0.25–3x), helitugevus ja heli allalaadimine ChatGPT ettelugemiseks. Tasuta ja privaatne.",
           "Kas mängija meeldib?", "Hinda", "Sulge"),
    "fa": ("ChatGPT بلندخوانی: سرعت، توقف و دانلود",
           "توقف، پرش ±۱۰ ثانیه، نوار پیشرفت، سرعت (0.25–3x)، میزان صدا و دانلود صوت برای بلندخوانی ChatGPT. رایگان و خصوصی.",
           "از پخش‌کننده راضی هستید؟", "امتیاز دهید", "بستن"),
    "fi": ("ChatGPT Lue ääneen: nopeus, tauko ja lataus",
           "Tauko, ±10 s hyppy, edistymispalkki, nopeus (0.25–3x), äänenvoimakkuus ja äänen lataus ChatGPT:n Lue ääneen -toimintoon. Ilmainen.",
           "Pidätkö soittimesta?", "Arvioi", "Sulje"),
    "fil": ("ChatGPT Basahin Nang Malakas: Bilis, Pause at Download",
            "Pause, laktaw ±10s, seek bar, bilis (0.25–3x), volume at pag-download ng audio para sa Read Aloud ng ChatGPT. Libre at pribado.",
            "Gusto mo ba ang player?", "I-rate", "Isara"),
    "fr": ("ChatGPT Lecture à voix haute : vitesse, pause, téléchargement",
           "Pause, saut de ±10 s, barre de progression, vitesse (0.25–3x), volume et téléchargement audio pour la lecture de ChatGPT. Gratuit.",
           "Vous aimez le lecteur ?", "Notez-le", "Fermer"),
    "gu": ("ChatGPT મોટેથી વાંચો: ઝડપ, થોભો અને ડાઉનલોડ",
           "ChatGPT ના મોટેથી વાંચન માટે થોભો, ±10 સેકન્ડ સ્કિપ, સીક બાર, ઝડપ (0.25–3x), વોલ્યુમ અને ઑડિયો ડાઉનલોડ. મફત અને ખાનગી.",
           "પ્લેયર ગમે છે?", "રેટિંગ આપો", "બંધ કરો"),
    "he": ("ChatGPT הקראה בקול: מהירות, השהיה והורדה",
           "השהיה, דילוג ±10 שניות, סרגל התקדמות, מהירות (0.25–3x), עוצמת קול והורדת השמע להקראה בקול של ChatGPT. חינמי ופרטי.",
           "נהנים מהנגן?", "דרגו אותו", "סגירה"),
    "hi": ("ChatGPT ज़ोर से पढ़ें: गति, विराम और डाउनलोड",
           "ChatGPT के ज़ोर से पढ़ने के लिए विराम, ±10 सेकंड स्किप, सीक बार, गति (0.25–3x), वॉल्यूम और ऑडियो डाउनलोड। मुफ़्त और निजी।",
           "प्लेयर पसंद आया?", "रेटिंग दें", "बंद करें"),
    "hr": ("ChatGPT Čitanje naglas: brzina, pauza i preuzimanje",
           "Pauza, preskok ±10 s, traka napretka, brzina (0.25–3x), glasnoća i preuzimanje zvuka za ChatGPT čitanje naglas. Besplatno.",
           "Sviđa li vam se player?", "Ocijenite", "Zatvori"),
    "hu": ("ChatGPT Felolvasás: sebesség, szünet és letöltés",
           "Szünet, ±10 mp ugrás, folyamatjelző, sebesség (0.25–3x), hangerő és hangletöltés a ChatGPT felolvasásához. Ingyenes és privát.",
           "Tetszik a lejátszó?", "Értékelje", "Bezárás"),
    "id": ("ChatGPT Bacakan: Kecepatan, Jeda & Unduh",
           "Jeda, lompat ±10 dtk, bilah progres, kecepatan (0.25–3x), volume, dan unduh audio untuk fitur Bacakan di ChatGPT. Gratis dan privat.",
           "Suka pemutarnya?", "Beri nilai", "Tutup"),
    "it": ("ChatGPT Leggi ad alta voce: velocità, pausa e download",
           "Pausa, salto di ±10 s, barra di avanzamento, velocità (0.25–3x), volume e download audio per la lettura di ChatGPT. Gratuito.",
           "Ti piace il lettore?", "Valutalo", "Chiudi"),
    "ja": ("ChatGPT 読み上げコントロール：速度・一時停止・ダウンロード",
           "ChatGPTの読み上げに一時停止、±10秒スキップ、シークバー、速度変更（0.25〜3倍）、音量調整、音声ダウンロードを追加。無料・プライバシー重視。",
           "プレーヤーはいかがですか？", "評価する", "閉じる"),
    "kn": ("ChatGPT ಗಟ್ಟಿಯಾಗಿ ಓದು: ವೇಗ, ವಿರಾಮ ಮತ್ತು ಡೌನ್‌ಲೋಡ್",
           "ChatGPT ಗಟ್ಟಿಯಾಗಿ ಓದಲು ವಿರಾಮ, ±10 ಸೆಕೆಂಡ್ ಸ್ಕಿಪ್, ಸೀಕ್ ಬಾರ್, ವೇಗ (0.25–3x), ವಾಲ್ಯೂಮ್ ಮತ್ತು ಆಡಿಯೋ ಡೌನ್‌ಲೋಡ್. ಉಚಿತ.",
           "ಪ್ಲೇಯರ್ ಇಷ್ಟವಾಯಿತೇ?", "ರೇಟ್ ಮಾಡಿ", "ಮುಚ್ಚಿ"),
    "ko": ("ChatGPT 소리 내어 읽기: 속도, 일시정지, 다운로드",
           "ChatGPT 소리 내어 읽기에 일시정지, ±10초 이동, 탐색 바, 속도(0.25–3x), 볼륨, 오디오 다운로드를 추가합니다. 무료이며 개인정보를 수집하지 않습니다.",
           "플레이어가 마음에 드시나요?", "평가하기", "닫기"),
    "lt": ("ChatGPT Skaityti garsiai: greitis, pauzė ir atsisiuntimas",
           "Pauzė, ±10 s peršokimas, eigos juosta, greitis (0.25–3x), garsumas ir garso atsisiuntimas ChatGPT skaitymui garsiai. Nemokama.",
           "Ar patinka grotuvas?", "Įvertinkite", "Uždaryti"),
    "lv": ("ChatGPT Lasīt skaļi: ātrums, pauze un lejupielāde",
           "Pauze, ±10 s pārlēkšana, progresa josla, ātrums (0.25–3x), skaļums un audio lejupielāde ChatGPT skaļai lasīšanai. Bezmaksas.",
           "Vai atskaņotājs patīk?", "Novērtējiet", "Aizvērt"),
    "ml": ("ChatGPT ഉറക്കെ വായിക്കുക: വേഗത, പോസ്, ഡൗൺലോഡ്",
           "ChatGPT ഉറക്കെ വായനയ്ക്ക് പോസ്, ±10 സെക്കൻഡ് സ്കിപ്പ്, സീക്ക് ബാർ, വേഗത (0.25–3x), വോളിയം, ഓഡിയോ ഡൗൺലോഡ്. സൗജന്യം.",
           "പ്ലെയർ ഇഷ്ടപ്പെട്ടോ?", "റേറ്റ് ചെയ്യുക", "അടയ്ക്കുക"),
    "mr": ("ChatGPT मोठ्याने वाचा: वेग, विराम आणि डाउनलोड",
           "ChatGPT च्या मोठ्याने वाचनासाठी विराम, ±10 सेकंद स्किप, सीक बार, वेग (0.25–3x), आवाज आणि ऑडिओ डाउनलोड. विनामूल्य आणि खाजगी.",
           "प्लेअर आवडला?", "रेटिंग द्या", "बंद करा"),
    "ms": ("ChatGPT Baca Kuat: Kelajuan, Jeda & Muat Turun",
           "Jeda, langkau ±10 saat, bar carian, kelajuan (0.25–3x), kelantangan dan muat turun audio untuk Baca Kuat ChatGPT. Percuma.",
           "Suka pemain ini?", "Beri penilaian", "Tutup"),
    "nl": ("ChatGPT Voorlezen: snelheid, pauze en downloaden",
           "Pauze, ±10 s overslaan, voortgangsbalk, snelheid (0.25–3x), volume en audio downloaden voor ChatGPT Voorlezen. Gratis en privé.",
           "Bevalt de speler?", "Beoordelen", "Sluiten"),
    "no": ("ChatGPT Les høyt: hastighet, pause og nedlasting",
           "Pause, hopp ±10 s, fremdriftslinje, hastighet (0.25–3x), volum og nedlasting av lyd for ChatGPTs Les høyt. Gratis og privat.",
           "Liker du spilleren?", "Gi vurdering", "Lukk"),
    "pl": ("ChatGPT Czytaj na głos: prędkość, pauza i pobieranie",
           "Pauza, przewijanie ±10 s, pasek postępu, prędkość (0.25–3x), głośność i pobieranie audio dla funkcji Czytaj na głos w ChatGPT.",
           "Podoba Ci się odtwarzacz?", "Oceń", "Zamknij"),
    "pt_BR": ("ChatGPT Ler em voz alta: velocidade, pausa e download",
              "Pausa, pulo de ±10 s, barra de progresso, velocidade (0.25–3x), volume e download do áudio para o Ler em voz alta do ChatGPT.",
              "Gostou do player?", "Avalie", "Fechar"),
    "pt_PT": ("ChatGPT Ler em voz alta: velocidade, pausa e transferência",
              "Pausa, salto de ±10 s, barra de progresso, velocidade (0.25–3x), volume e transferência de áudio para o Ler em voz alta do ChatGPT.",
              "Gosta do leitor?", "Avaliar", "Fechar"),
    "ro": ("ChatGPT Citește cu voce tare: viteză, pauză și descărcare",
           "Pauză, salt ±10 s, bară de progres, viteză (0.25–3x), volum și descărcare audio pentru citirea cu voce tare în ChatGPT. Gratuit.",
           "Îți place playerul?", "Evaluează", "Închide"),
    "ru": ("ChatGPT Чтение вслух: скорость, пауза и скачивание",
           "Пауза, перемотка ±10 с, шкала прогресса, скорость (0.25–3x), громкость и скачивание аудио для чтения вслух в ChatGPT. Бесплатно.",
           "Нравится плеер?", "Оценить", "Закрыть"),
    "sk": ("ChatGPT Čítanie nahlas: rýchlosť, pauza a stiahnutie",
           "Pauza, preskočenie ±10 s, posuvník, rýchlosť (0.25–3x), hlasitosť a stiahnutie zvuku pre čítanie nahlas v ChatGPT. Zadarmo.",
           "Páči sa vám prehrávač?", "Ohodnotiť", "Zavrieť"),
    "sl": ("ChatGPT Branje na glas: hitrost, premor in prenos",
           "Premor, preskok ±10 s, vrstica napredka, hitrost (0.25–3x), glasnost in prenos zvoka za branje na glas v ChatGPT. Brezplačno.",
           "Vam je predvajalnik všeč?", "Ocenite", "Zapri"),
    "sr": ("ChatGPT Читање наглас: брзина, пауза и преузимање",
           "Пауза, прескок ±10 с, трака напретка, брзина (0.25–3x), јачина звука и преузимање звука за читање наглас у ChatGPT-у. Бесплатно.",
           "Да ли вам се свиђа плејер?", "Оцените", "Затвори"),
    "sv": ("ChatGPT Läs upp: hastighet, paus och nedladdning",
           "Paus, hoppa ±10 s, förloppsfält, hastighet (0.25–3x), volym och nedladdning av ljud för ChatGPT:s Läs upp. Gratis och privat.",
           "Gillar du spelaren?", "Betygsätt", "Stäng"),
    "sw": ("ChatGPT Soma kwa Sauti: Kasi, Sitisha na Pakua",
           "Sitisha, ruka ±10s, upau wa maendeleo, kasi (0.25–3x), kiwango cha sauti na kupakua sauti kwa Soma kwa Sauti ya ChatGPT. Bure.",
           "Unapenda kicheza sauti?", "Kadiria", "Funga"),
    "ta": ("ChatGPT சத்தமாகப் படி: வேகம், இடைநிறுத்தம், பதிவிறக்கம்",
           "ChatGPT சத்தமாகப் படிக்க இடைநிறுத்தம், ±10 வினாடி தாவல், முன்னேற்றப் பட்டி, வேகம் (0.25–3x), ஒலியளவு, ஆடியோ பதிவிறக்கம். இலவசம்.",
           "பிளேயர் பிடித்திருக்கிறதா?", "மதிப்பிடுங்கள்", "மூடு"),
    "te": ("ChatGPT బిగ్గరగా చదువు: వేగం, పాజ్ & డౌన్‌లోడ్",
           "ChatGPT బిగ్గరగా చదవడానికి పాజ్, ±10 సె. స్కిప్, సీక్ బార్, వేగం (0.25–3x), వాల్యూమ్, ఆడియో డౌన్‌లోడ్. ఉచితం మరియు ప్రైవేట్.",
           "ప్లేయర్ నచ్చిందా?", "రేటింగ్ ఇవ్వండి", "మూసివేయి"),
    "th": ("ChatGPT อ่านออกเสียง: ความเร็ว หยุดชั่วคราว และดาวน์โหลด",
           "หยุดชั่วคราว ข้าม ±10 วินาที แถบเลื่อน ความเร็ว (0.25–3x) ระดับเสียง และดาวน์โหลดเสียงสำหรับการอ่านออกเสียงของ ChatGPT ใช้ฟรี",
           "ชอบเครื่องเล่นนี้ไหม?", "ให้คะแนน", "ปิด"),
    "tr": ("ChatGPT Sesli Oku: Hız, Duraklat ve İndir",
           "ChatGPT Sesli Oku için duraklatma, ±10 sn atlama, ilerleme çubuğu, hız (0.25–3x), ses düzeyi ve ses indirme. Ücretsiz ve gizli.",
           "Oynatıcıyı beğendiniz mi?", "Puan verin", "Kapat"),
    "uk": ("ChatGPT Читання вголос: швидкість, пауза та завантаження",
           "Пауза, перемотування ±10 с, шкала прогресу, швидкість (0.25–3x), гучність і завантаження аудіо для читання вголос у ChatGPT.",
           "Подобається плеєр?", "Оцінити", "Закрити"),
    "vi": ("ChatGPT Đọc to: Tốc độ, Tạm dừng & Tải xuống",
           "Tạm dừng, tua ±10 giây, thanh tiến trình, tốc độ (0.25–3x), âm lượng và tải âm thanh cho tính năng Đọc to của ChatGPT. Miễn phí.",
           "Bạn thích trình phát này?", "Đánh giá", "Đóng"),
    "zh_CN": ("ChatGPT 朗读控制：倍速、暂停与下载",
              "为 ChatGPT 朗读功能添加暂停、±10 秒跳转、进度条、倍速（0.25–3x）、音量调节和音频下载。免费且保护隐私。",
              "喜欢这个播放器吗？", "去评分", "关闭"),
    "zh_TW": ("ChatGPT 朗讀控制：倍速、暫停與下載",
              "為 ChatGPT 朗讀功能加入暫停、±10 秒跳轉、進度列、倍速（0.25–3x）、音量調整與音訊下載。免費且重視隱私。",
              "喜歡這個播放器嗎？", "前往評分", "關閉"),
}
T["es_419"] = T["es"]

# Keyboard shortcut names, shown at chrome://extensions/shortcuts
CMD = {
    "en": ("Rewind 10 seconds", "Play / pause", "Forward 10 seconds"),
    "am": ("10 ሰከንድ ወደ ኋላ", "አጫውት / አቁም", "10 ሰከንድ ወደ ፊት"),
    "ar": ("الرجوع 10 ثوانٍ", "تشغيل / إيقاف مؤقت", "التقدم 10 ثوانٍ"),
    "bg": ("Назад с 10 секунди", "Пускане / пауза", "Напред с 10 секунди"),
    "bn": ("10 সেকেন্ড পিছনে", "চালান / বিরতি", "10 সেকেন্ড সামনে"),
    "ca": ("Enrere 10 segons", "Reprodueix / pausa", "Endavant 10 segons"),
    "cs": ("Zpět o 10 sekund", "Přehrát / pozastavit", "Vpřed o 10 sekund"),
    "da": ("Spol 10 sekunder tilbage", "Afspil / pause", "Spol 10 sekunder frem"),
    "de": ("10 Sekunden zurück", "Wiedergabe / Pause", "10 Sekunden vor"),
    "el": ("Πίσω 10 δευτερόλεπτα", "Αναπαραγωγή / παύση", "Μπροστά 10 δευτερόλεπτα"),
    "es": ("Retroceder 10 segundos", "Reproducir / pausar", "Avanzar 10 segundos"),
    "es_419": ("Retroceder 10 segundos", "Reproducir / pausar", "Adelantar 10 segundos"),
    "et": ("10 sekundit tagasi", "Esita / peata", "10 sekundit edasi"),
    "fa": ("۱۰ ثانیه عقب", "پخش / توقف", "۱۰ ثانیه جلو"),
    "fi": ("10 sekuntia taaksepäin", "Toista / tauko", "10 sekuntia eteenpäin"),
    "fil": ("Bumalik nang 10 segundo", "I-play / i-pause", "Umabante nang 10 segundo"),
    "fr": ("Reculer de 10 secondes", "Lecture / pause", "Avancer de 10 secondes"),
    "gu": ("10 સેકન્ડ પાછળ", "ચલાવો / થોભાવો", "10 સેકન્ડ આગળ"),
    "he": ("10 שניות אחורה", "הפעלה / השהיה", "10 שניות קדימה"),
    "hi": ("10 सेकंड पीछे", "चलाएँ / रोकें", "10 सेकंड आगे"),
    "hr": ("Natrag 10 sekundi", "Reproduciraj / pauziraj", "Naprijed 10 sekundi"),
    "hu": ("Vissza 10 másodperccel", "Lejátszás / szünet", "Előre 10 másodperccel"),
    "id": ("Mundur 10 detik", "Putar / jeda", "Maju 10 detik"),
    "it": ("Indietro di 10 secondi", "Riproduci / pausa", "Avanti di 10 secondi"),
    "ja": ("10 秒戻る", "再生 / 一時停止", "10 秒進む"),
    "kn": ("10 ಸೆಕೆಂಡ್ ಹಿಂದೆ", "ಪ್ಲೇ / ವಿರಾಮ", "10 ಸೆಕೆಂಡ್ ಮುಂದೆ"),
    "ko": ("10초 뒤로", "재생 / 일시정지", "10초 앞으로"),
    "lt": ("Atgal 10 sekundžių", "Leisti / pristabdyti", "Pirmyn 10 sekundžių"),
    "lv": ("Atpakaļ 10 sekundes", "Atskaņot / pauzēt", "Uz priekšu 10 sekundes"),
    "ml": ("10 സെക്കൻഡ് പിന്നോട്ട്", "പ്ലേ / താൽക്കാലികമായി നിർത്തുക", "10 സെക്കൻഡ് മുന്നോട്ട്"),
    "mr": ("10 सेकंद मागे", "प्ले / थांबवा", "10 सेकंद पुढे"),
    "ms": ("Undur 10 saat", "Main / jeda", "Maju 10 saat"),
    "nl": ("10 seconden terug", "Afspelen / pauzeren", "10 seconden vooruit"),
    "no": ("Spol 10 sekunder tilbake", "Spill av / pause", "Spol 10 sekunder frem"),
    "pl": ("Cofnij o 10 sekund", "Odtwórz / wstrzymaj", "Do przodu o 10 sekund"),
    "pt_BR": ("Voltar 10 segundos", "Reproduzir / pausar", "Avançar 10 segundos"),
    "pt_PT": ("Recuar 10 segundos", "Reproduzir / pausar", "Avançar 10 segundos"),
    "ro": ("Înapoi 10 secunde", "Redare / pauză", "Înainte 10 secunde"),
    "ru": ("Назад на 10 секунд", "Воспроизвести / пауза", "Вперёд на 10 секунд"),
    "sk": ("Späť o 10 sekúnd", "Prehrať / pozastaviť", "Dopredu o 10 sekúnd"),
    "sl": ("Nazaj za 10 sekund", "Predvajaj / premor", "Naprej za 10 sekund"),
    "sr": ("Назад 10 секунди", "Пусти / паузирај", "Напред 10 секунди"),
    "sv": ("Spola tillbaka 10 sekunder", "Spela upp / pausa", "Spola fram 10 sekunder"),
    "sw": ("Rudi nyuma sekunde 10", "Cheza / sitisha", "Songa mbele sekunde 10"),
    "ta": ("10 விநாடிகள் பின்னால்", "இயக்கு / இடைநிறுத்து", "10 விநாடிகள் முன்னால்"),
    "te": ("10 సెకన్లు వెనక్కి", "ప్లే / పాజ్", "10 సెకన్లు ముందుకు"),
    "th": ("ย้อนกลับ 10 วินาที", "เล่น / หยุดชั่วคราว", "ข้ามไปข้างหน้า 10 วินาที"),
    "tr": ("10 saniye geri", "Oynat / duraklat", "10 saniye ileri"),
    "uk": ("Назад на 10 секунд", "Відтворити / пауза", "Уперед на 10 секунд"),
    "vi": ("Tua lại 10 giây", "Phát / tạm dừng", "Tua tới 10 giây"),
    "zh_CN": ("后退 10 秒", "播放 / 暂停", "前进 10 秒"),
    "zh_TW": ("倒退 10 秒", "播放 / 暫停", "快轉 10 秒"),
}
assert set(CMD) == set(T), sorted(set(CMD) ^ set(T))
for _lang in T:
    T[_lang] = T[_lang] + CMD[_lang]

KEYS = [
    ("extName", "Extension name in the Chrome Web Store and browser (max 75 chars)"),
    ("extDescription", "Short description in the Chrome Web Store (max 132 chars)"),
    ("rateTitle", "Rating prompt shown in the player after a few uses"),
    ("rateAction", "Rating prompt button that opens the store review page"),
    ("rateDismiss", "Rating prompt button that hides the prompt for good"),
    ("cmdRewind", "Keyboard shortcut name: jump back 10 seconds in the playing audio"),
    ("cmdPlayPause", "Keyboard shortcut name: play or pause the audio"),
    ("cmdForward", "Keyboard shortcut name: jump forward 10 seconds in the playing audio"),
]

root = sys.argv[1]
problems = []
for lang, values in sorted(T.items()):
    assert len(values) == len(KEYS), lang
    name, desc = values[0], values[1]
    if len(name) > 75:
        problems.append(f"{lang}: name {len(name)} > 75")
    if len(desc) > 132:
        problems.append(f"{lang}: description {len(desc)} > 132")
    if "ChatGPT" not in name or "ChatGPT" not in desc:
        problems.append(f"{lang}: missing 'ChatGPT'")
    messages = {key: {"message": value, "description": note} for (key, note), value in zip(KEYS, values)}
    player = PLAYER["es" if lang == "es_419" else lang]
    if set(player) != set(PLAYER["en"]):
        problems.append(f"{lang}: player keys differ from en")
    for key, value in player.items():
        if value.count("$") != PLAYER["en"][key].count("$"):
            problems.append(f"{lang}: {key} placeholders differ from en")
        entry = {"message": value, "description": f"Player UI. English: {PLAYER['en'][key]}"}
        # Chrome's documented form: named placeholders whose content is $1, $2
        numbers = sorted(set(re.findall(r"\$(\d)", value)))
        if numbers:
            entry["message"] = re.sub(r"\$(\d)", r"$arg\1$", value)
            entry["placeholders"] = {f"arg{n}": {"content": f"${n}"} for n in numbers}
        messages[key] = entry
    folder = os.path.join(root, "_locales", lang)
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, "messages.json"), "w", encoding="utf-8") as f:
        json.dump(messages, f, ensure_ascii=False, indent=2)
        f.write("\n")

print(f"locales: {len(T)}")
print("\n".join(problems) if problems else "all within limits")
if problems:
    raise SystemExit(1)  # CI fails on a too-long or broken string
print("longest description:", max((len(v[1]), k) for k, v in T.items()))
