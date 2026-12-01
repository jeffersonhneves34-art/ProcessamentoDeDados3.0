// app.js
// Implementa as Partes 01, 02 e 03.
// Dependências esperadas: Plotly, SheetJS (XLSX) e FileSaver (saveAs).

// ---------- Configuração ----------

const CONFIG = {
  OUTLIER_WINDOW: 11,
  OUTLIER_THRESHOLD: 2.0,
  SAMPLE_INTERVAL_MS: 17 * 60 * 1000,
  COLUMN_MATCH_RATIO: 0.7,
  MAX_SAMPLE_ROWS: 20,
  NUMERIC_FIELD_ORDER: [
    'eastROV',
    'northROV',
    'heightROV',
    'dqzROV',
    'altROV',
    'eastTMS',
    'northTMS',
    'heightTMS',
    'eastTMSb',
    'northTMSb',
    'heightTMSb'
  ]
};

// ---------- Debug ----------

const DEBUG = false;
const dlog = (...args) => {
  if (DEBUG) console.log(...args);
};

// ---------- Estado global ----------

const state = {
  shared: {
    raw: null,
    fileName: null
  },
  part1: {
    parsed: null
  },
  part2: {
    raw: null,
    concat: null
  },
  part3: {
    table: null
  },
  annotations: []
};

// ---------- Utilitários ----------

const $ = id => document.getElementById(id);

function requireElement(id) {
  const element = $(id);
  if (!element) {
    throw new Error(`Elemento HTML não encontrado: #${id}`);
  }
  return element;
}

function fmt(value, decimals = 2) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(decimals) : '';
}

function parseFloatOrNA(value) {
  if (value === undefined || value === null) return NaN;

  const text = String(value).trim();
  if (!text || /^N\/A$/i.test(text)) return NaN;

  // Aceita vírgula como separador decimal.
  const normalized = text.replace(',', '.');

  // Exige que todo o conteúdo seja numérico, evitando aceitar "12abc" como 12.
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) {
    return NaN;
  }

  const number = Number(normalized);
  return Number.isFinite(number) ? number : NaN;
}

function setMessage(text, isError = false) {
  const message = $('messages');
  if (!message) return;

  message.textContent = text;
  message.style.color = isError ? '#ff6b6b' : '#f4f6f9';
  message.style.borderLeftColor = isError ? '#ff6b6b' : '#d9a441';
}

function setText(id, text) {
  const element = $(id);
  if (element) element.textContent = text;
}

// ---------- Leitura de arquivos ----------

function makeDropzone(dropElement, inputElement, handler) {
  if (!dropElement || !inputElement) {
    console.error('Área de arquivo ou input não encontrado.');
    return;
  }

  dropElement.addEventListener('click', () => inputElement.click());

  inputElement.addEventListener('change', event => {
    const file = event.target.files?.[0];
    if (file) handler(file, dropElement);

    // Permite selecionar novamente o mesmo arquivo.
    event.target.value = '';
  });

  dropElement.addEventListener('dragover', event => {
    event.preventDefault();
    dropElement.style.borderColor = '#888';
  });

  dropElement.addEventListener('dragleave', () => {
    dropElement.style.borderColor = 'rgba(255,255,255,0.06)';
  });

  dropElement.addEventListener('drop', event => {
    event.preventDefault();
    dropElement.style.borderColor = 'rgba(255,255,255,0.06)';

    const file = event.dataTransfer?.files?.[0];
    if (file) handler(file, dropElement);
  });

  dropElement.addEventListener('paste', event => {
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;

    const file = new File([text], 'pasted.txt', { type: 'text/plain' });
    handler(file, dropElement);
  });
}

const readFileAsText = file => file.text();

// ---------- Datas e horários ----------

function makeValidDate(year, month, day, hour, minute, second = 0) {
  const date = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    0
  );

  // O construtor Date normaliza datas inválidas, como 32 de janeiro.
  // Esta verificação rejeita essas normalizações.
  if (
    date.getFullYear() !== Number(year) ||
    date.getMonth() !== Number(month) - 1 ||
    date.getDate() !== Number(day) ||
    date.getHours() !== Number(hour) ||
    date.getMinutes() !== Number(minute) ||
    date.getSeconds() !== Number(second)
  ) {
    return null;
  }

  return date;
}

function tryParseDateTime(value) {
  if (value === undefined || value === null) return null;

  const text = String(value).trim();
  if (!text) return null;

  // DD/MM/YYYY HH:MM[:SS] ou DD-MM-YYYY HH:MM[:SS]
  let match = text.match(
    /^(\d{2})[/-](\d{2})[/-](\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/
  );

  if (match) {
    return makeValidDate(
      match[3],
      match[2],
      match[1],
      match[4],
      match[5],
      match[6] ?? 0
    );
  }

  // YYYY-MM-DD HH:MM[:SS] ou YYYY/MM/DD HH:MM[:SS]
  match = text.match(
    /^(\d{4})[/-](\d{2})[/-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/
  );

  if (match) {
    return makeValidDate(
      match[1],
      match[2],
      match[3],
      match[4],
      match[5],
      match[6] ?? 0
    );
  }

  // Hora isolada: não associa silenciosamente à data de hoje.
  // Sem uma data, não é seguro ordenar registros históricos.
  if (/^\d{2}:\d{2}(?::\d{2})?$/.test(text)) {
    return null;
  }

  // ISO com timezone explícito, por exemplo:
  // 2024-01-02T10:00:00Z ou 2024-01-02T10:00:00-03:00
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const timestamp = Date.parse(text);
    return Number.isNaN(timestamp) ? null : new Date(timestamp);
  }

  return null;
}

function parseTdpTime(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;

  const match = text.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    throw new Error('O horário TDP deve estar no formato HH:MM.');
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);

  if (hours > 23 || minutes > 59) {
    throw new Error('O horário TDP informado não é válido.');
  }

  return hours * 3600 + minutes * 60;
}

// ---------- Delimitador e parser de texto tabular ----------

function countDelimitersOutsideQuotes(line, delimiter) {
  let insideQuotes = false;
  let count = 0;

  for (let index = 0; index < line.length; index++) {
    const character = line[index];

    if (character === '"') {
      // Aspas duplicadas dentro de campo entre aspas: "".
      if (insideQuotes && line[index + 1] === '"') {
        index++;
        continue;
      }

      insideQuotes = !insideQuotes;
      continue;
    }

    if (character === delimiter && !insideQuotes) {
      count++;
    }
  }

  return count;
}

function detectDelimiter(text) {
  const lines = text
    .split(/\r?\n/)
    .filter(line => line.trim() !== '')
    .slice(0, 10);

  if (lines.length === 0) return null;

  const candidates = [',', '\t', ';', '|'];
  const scores = [];

  for (const delimiter of candidates) {
    const counts = lines.map(line =>
      countDelimitersOutsideQuotes(line, delimiter)
    );

    const average = counts.reduce((sum, count) => sum + count, 0) / counts.length;
    if (average < 1) continue;

    const variance =
      counts.reduce((sum, count) => sum + (count - average) ** 2, 0) /
      counts.length;

    scores.push({
      delimiter,
      average,
      variance,
      consistency: average / (variance + 1)
    });
  }

  // Espaços: considera apenas sequências de dois ou mais espaços.
  const spaceCounts = lines.map(
    line => (line.match(/\s{2,}/g) || []).length
  );
  const spaceAverage =
    spaceCounts.reduce((sum, count) => sum + count, 0) / spaceCounts.length;

  if (spaceAverage >= 1) {
    const spaceVariance =
      spaceCounts.reduce(
        (sum, count) => sum + (count - spaceAverage) ** 2,
        0
      ) / spaceCounts.length;

    scores.push({
      delimiter: 'space',
      average: spaceAverage,
      variance: spaceVariance,
      consistency: spaceAverage / (spaceVariance + 1)
    });
  }

  const best = scores
    .filter(score => score.average >= 1)
    .sort((a, b) => {
      if (b.consistency !== a.consistency) {
        return b.consistency - a.consistency;
      }
      return b.average - a.average;
    })[0];

  dlog('Pontuações de delimitador:', scores);
  dlog('Delimitador selecionado:', best?.delimiter ?? null);

  return best?.delimiter ?? null;
}

function parseLine(line, delimiter) {
  if (delimiter === 'space') {
    return line
      .trim()
      .split(/\s{2,}/)
      .map(value => value.trim());
  }

  if (delimiter === '\t') {
    return line.split('\t').map(value => value.trim());
  }

  const result = [];
  let current = '';
  let insideQuotes = false;

  for (let index = 0; index < line.length; index++) {
    const character = line[index];

    if (character === '"') {
      // Aspas duplicadas dentro de um campo entre aspas.
      if (insideQuotes && line[index + 1] === '"') {
        current += '"';
        index++;
      } else {
        insideQuotes = !insideQuotes;
      }

      continue;
    }

    if (character === delimiter && !insideQuotes) {
      result.push(current.trim());
      current = '';
      continue;
    }

    current += character;
  }

  result.push(current.trim());
  return result;
}

function parseDelimitedText(text) {
  const delimiter = detectDelimiter(text);
  if (!delimiter) {
    throw new Error('Não foi possível detectar o delimitador do arquivo.');
  }

  const rows = text
    .split(/\r?\n/)
    .filter(line => line.trim() !== '')
    .map(line => parseLine(line, delimiter))
    .filter(row => row.length > 0);

  if (!rows.length) {
    throw new Error('O arquivo não contém linhas válidas.');
  }

  return { delimiter, rows };
}

// ---------- Identificação de colunas ----------

function detectColumns(rows) {
  const sample = rows.slice(0, CONFIG.MAX_SAMPLE_ROWS);
  const maxColumns = Math.max(...sample.map(row => row.length));

  let timeColumnIndex = -1;

  for (let columnIndex = 0; columnIndex < maxColumns; columnIndex++) {
    const values = sample
      .map(row => row[columnIndex])
      .filter(value => value !== undefined && String(value).trim() !== '');

    // Evita classificar coluna vazia como data.
    if (!values.length) continue;

    const validDates = values.filter(value => tryParseDateTime(value) !== null);

    if (validDates.length / values.length >= CONFIG.COLUMN_MATCH_RATIO) {
      timeColumnIndex = columnIndex;
      break;
    }
  }

  const numericColumns = [];

  for (let columnIndex = 0; columnIndex < maxColumns; columnIndex++) {
    if (columnIndex === timeColumnIndex) continue;

    const values = sample
      .map(row => row[columnIndex])
      .filter(value => value !== undefined && String(value).trim() !== '');

    // Evita classificar coluna vazia como numérica.
    if (!values.length) continue;

    const validNumbers = values.filter(
      value => Number.isFinite(parseFloatOrNA(value))
    );

    if (validNumbers.length / values.length >= CONFIG.COLUMN_MATCH_RATIO) {
      numericColumns.push(columnIndex);
    }
  }

  return {
    timeColumnIndex,
    numericColumns,
    totalColumns: maxColumns
  };
}

function isHeaderRow(row, timeColumnIndex) {
  const text = row.join(' ').toLowerCase();

  if (/\b(time|date|hora|data|timestamp)\b/.test(text)) {
    return true;
  }

  return (
    timeColumnIndex >= 0 &&
    tryParseDateTime(row[timeColumnIndex]) === null
  );
}

function parseInputData(text) {
  const { delimiter, rows } = parseDelimitedText(text);
  const columnInfo = detectColumns(rows);

  if (columnInfo.timeColumnIndex === -1) {
    throw new Error('Não foi possível identificar a coluna de data/hora.');
  }

  let dataRows = rows;

  if (isHeaderRow(rows[0], columnInfo.timeColumnIndex)) {
    dataRows = rows.slice(1);
  }

  if (columnInfo.numericColumns.length < 9) {
    throw new Error(
      `Foram identificadas apenas ${columnInfo.numericColumns.length} colunas numéricas. ` +
      'São necessárias pelo menos 9 para mapear as alturas de ROV e TMS.'
    );
  }

  const records = dataRows
    .map((row, rowIndex) => {
      const time = tryParseDateTime(row[columnInfo.timeColumnIndex]);
      if (!time) return null;

      const numericValues = columnInfo.numericColumns.map(columnIndex =>
        parseFloatOrNA(row[columnIndex])
      );

      const record = {
        raw: row,
        time,
        index: rowIndex
      };

      CONFIG.NUMERIC_FIELD_ORDER.forEach((fieldName, index) => {
        record[fieldName] = numericValues[index] ?? NaN;
      });

      return record;
    })
    .filter(Boolean)
    .sort((a, b) => a.time - b.time);

  if (!records.length) {
    throw new Error('Nenhuma linha com data/hora válida foi encontrada.');
  }

  return {
    delimiter,
    columnInfo,
    records,
    inputRowCount: dataRows.length
  };
}

// ---------- Remoção de outliers ----------

function median(values) {
  if (!values.length) return NaN;

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2) return sorted[middle];

  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function removeOutliersByLocalMedian(
  points,
  windowSize = CONFIG.OUTLIER_WINDOW,
  threshold = CONFIG.OUTLIER_THRESHOLD
) {
  if (!points.length) return [];

  const safeWindowSize = Math.max(1, Math.floor(windowSize));
  const halfWindow = Math.floor(safeWindowSize / 2);

  return points.filter((point, index) => {
    const start = Math.max(0, index - halfWindow);
    const end = Math.min(points.length, index + halfWindow + 1);
    const window = points.slice(start, end);

    const medianX = median(window.map(item => item.x));
    const medianY = median(window.map(item => item.y));
    const medianZ = median(window.map(item => item.z));

    const distance = Math.sqrt(
      (point.x - medianX) ** 2 +
      (point.y - medianY) ** 2 +
      (point.z - medianZ) ** 2
    );

    return distance <= threshold;
  });
}

// ---------- Carregamento do arquivo compartilhado ----------

makeDropzone(
  $('dropzoneShared'),
  $('fileInputShared'),
  async file => {
    try {
      setMessage('Lendo arquivo de entrada...');

      state.shared.raw = await readFileAsText(file);
      state.shared.fileName = file.name;
      state.part1.parsed = null;
      state.part3.table = null;

      setText(
        'shared-summary',
        `Arquivo carregado: ${file.name} — ${state.shared.raw.length} caracteres. ` +
        'Pronto para as Partes 01 e 03.'
      );

      setText('part1-summary', '');
      setText('part3-summary', '');
      setMessage('Arquivo pronto para processamento.');
    } catch (error) {
      setMessage(`Erro ao ler o arquivo: ${error.message}`, true);
      console.error(error);
    }
  }
);

// ---------- Parte 01 ----------

const processButton1 = $('processBtn1');

if (processButton1) {
  processButton1.addEventListener('click', () => {
    if (!state.shared.raw) {
      setMessage('Carregue o arquivo de entrada antes de processar.', true);
      return;
    }

    try {
      processPart1(state.shared.raw, $('tdpInput')?.value ?? '');
    } catch (error) {
      setMessage(`Erro no processamento da Parte 01: ${error.message}`, true);
      console.error(error);
    }
  });
}

function processPart1(text, tdpHHMM) {
  setMessage('Processando Parte 01...');

  const parsed = parseInputData(text);
  const records = parsed.records;
  const tdpTimeOfDay = parseTdpTime(tdpHHMM);

  const startTime = records[0].time;
  const endTime = records[records.length - 1].time;

  setText(
    'part1-summary',
    `Início: ${startTime.toLocaleString('pt-BR')} — ` +
    `fim: ${endTime.toLocaleString('pt-BR')} — ` +
    `${records.length} linhas válidas.`
  );

  for (const record of records) {
    const secondsOfDay =
      record.time.getHours() * 3600 +
      record.time.getMinutes() * 60 +
      record.time.getSeconds();

    if (tdpTimeOfDay === null || secondsOfDay < tdpTimeOfDay) {
      // Antes do TDP: soma Alt_ROV e DQZ_ROV.
        const hasAltitude = Number.isFinite(record.altROV);
      const hasDqz = Number.isFinite(record.dqzROV);

      record.effectiveROVHeight =
        hasAltitude || hasDqz
          ? (hasAltitude ? record.altROV : 0) +
            (hasDqz ? record.dqzROV : 0)
          : NaN;
    } else {
      // No horário do TDP ou depois: usa apenas dqzROV.
        record.effectiveROVHeight = record.dqzROV;
    }
  }

  const rovPoints = records
    .map(record => ({
      x: record.eastROV,
      y: record.northROV,
      z: record.effectiveROVHeight,
      time: record.time,
      origIndex: record.index,
      row: record
    }))
    .filter(point =>
      Number.isFinite(point.x) &&
      Number.isFinite(point.y) &&
      Number.isFinite(point.z)
    );

  const tmsPoints = records
    .map(record => ({
      x: record.eastTMS,
      y: record.northTMS,
      z: record.heightTMS,
      time: record.time,
      origIndex: record.index,
      row: record
    }))
    .filter(point =>
      Number.isFinite(point.x) &&
      Number.isFinite(point.y) &&
      Number.isFinite(point.z)
    );

  const rovFiltered = removeOutliersByLocalMedian(rovPoints);
  const tmsFiltered = removeOutliersByLocalMedian(tmsPoints);

  const rovLines = rovFiltered.map(point =>
    `XY=${fmt(point.x)},${fmt(point.y)},${fmt(-Math.abs(point.z))}`
  );

  const tmsLines = tmsFiltered.map(point =>
    `XY=${fmt(point.x)},${fmt(point.y)},${fmt(point.z)}`
  );

  state.part1.parsed = {
    parsed,
    rovLines,
    tmsLines,
    rovFiltered,
    tmsFiltered
  };

  plot3D(rovFiltered, tmsFiltered);

  setText(
    'part1-summary',
    `Início: ${startTime.toLocaleString('pt-BR')} — ` +
    `fim: ${endTime.toLocaleString('pt-BR')} — ` +
    `${records.length} linhas válidas. ` +
    `Outliers removidos: ROV ${rovPoints.length - rovFiltered.length}, ` +
    `TMS ${tmsPoints.length - tmsFiltered.length}.`
  );

  downloadPart1Files();

  // Mantém a geração automática da Parte 03, usando o mesmo parser validado.
  processPart3(text);
}

function downloadPart1Files() {
  if (!state.part1.parsed) return;

  if (typeof saveAs !== 'function') {
    throw new Error('A biblioteca FileSaver (saveAs) não está carregada.');
  }

  const rovBlob = new Blob(
    [state.part1.parsed.rovLines.join('\n')],
    { type: 'text/plain;charset=utf-8' }
  );

  const tmsBlob = new Blob(
    [state.part1.parsed.tmsLines.join('\n')],
    { type: 'text/plain;charset=utf-8' }
  );

  saveAs(rovBlob, 'TRACK_ROV.txt');
  saveAs(tmsBlob, 'TRACK_TMS.txt');
}

// ---------- Gráfico 3D ----------

function plot3D(rovPoints, tmsPoints) {
  if (typeof Plotly === 'undefined') {
    throw new Error('A biblioteca Plotly não está carregada.');
  }

  const rovTrace = {
    x: rovPoints.map(point => point.x),
    y: rovPoints.map(point => point.y),
    z: rovPoints.map(point => -Math.abs(point.z)),
    mode: 'lines+markers',
    type: 'scatter3d',
    name: 'ROV',
    marker: { size: 2, color: '#fceb03' },
    line: { width: 2, color: '#fceb03' },
    text: rovPoints.map(point => point.time.toLocaleString('pt-BR')),
    hovertemplate:
      '<b>ROV</b><br>Height: %{z:.2f}<br>Tempo: %{text}<extra></extra>'
  };

  const tmsTrace = {
    x: tmsPoints.map(point => point.x),
    y: tmsPoints.map(point => point.y),
    z: tmsPoints.map(point => point.z),
    mode: 'lines+markers',
    type: 'scatter3d',
    name: 'TMS',
    marker: { size: 2, color: '#fd0000' },
    line: { width: 2, color: '#fd0000' },
    text: tmsPoints.map(point => point.time.toLocaleString('pt-BR')),
    hovertemplate:
      '<b>TMS</b><br>Height: %{z:.2f}<br>Tempo: %{text}<extra></extra>'
  };

  const layout = {
    paper_bgcolor: '#02060c',
    plot_bgcolor: '#02060c',
    font: { color: '#8ea3bd' },
    scene: {
      xaxis: {
        title: '',
        backgroundcolor: '#02060c',
        showgrid: false,
        zeroline: false,
        showbackground: true,
        showticklabels: false
      },
      yaxis: {
        title: '',
        backgroundcolor: '#02060c',
        showgrid: false,
        zeroline: false,
        showbackground: true,
        showticklabels: false
      },
      zaxis: {
        title: '',
        backgroundcolor: '#02060c',
        showgrid: false,
        zeroline: false,
        showbackground: true,
        showticklabels: false
      }
    },
    margin: { l: 0, r: 0, b: 0, t: 40 },
    legend: {
      x: 0.54,
      y: 0.7,
      xanchor: 'left',
      yanchor: 'top',
      bgcolor: 'rgba(0,0,0,0.7)',
      font: { color: '#ddd' }
    },
    annotations: state.annotations
  };

  Plotly.newPlot('plot3d', [rovTrace, tmsTrace], layout, {
    responsive: true
  });
}

// ---------- Carimbos no gráfico ----------

function setupStampInput() {
  const stampElement = $('stampInput');
  if (!stampElement) return;

  stampElement.addEventListener('keydown', event => {
    const isSubmitKey =
      (event.ctrlKey || event.shiftKey) &&
      event.key === 'Enter';

    if (!isSubmitKey || !state.part1.parsed) return;

    event.preventDefault();

    const text = event.target.value.trim();
    if (!text) return;

    state.annotations.push({
      showarrow: false,
      text: text.replace(/\n/g, '<br>'),
      x: 0.54,
      y: 0.63 - (state.annotations.length * 0.03),
      xref: 'paper',
      yref: 'paper',
      xanchor: 'left',
      yanchor: 'top',
      font: { size: 12, color: '#fff' },
      borderwidth: 1,
      borderpad: 6
    });

    Plotly.relayout('plot3d', {
      annotations: state.annotations
    });

    event.target.value = '';
    setMessage(`Carimbo adicionado ao gráfico (${state.annotations.length} total).`);
  });
}

// ---------- Parte 02 ----------

makeDropzone(
  $('dropzone2'),
  $('fileInput2'),
  async file => {
    try {
      setMessage('Lendo arquivo da Parte 02...');
      state.part2.raw = await readFileAsText(file);
      state.part2.concat = null;

      setText(
        'part2-summary',
        `Arquivo carregado: ${file.name} — ${state.part2.raw.length} caracteres.`
      );

      const downloadButton = $('downloadConcat');
      if (downloadButton) downloadButton.disabled = true;

      setMessage('Arquivo da Parte 02 pronto para processamento.');
    } catch (error) {
      setMessage(`Erro ao ler o arquivo: ${error.message}`, true);
      console.error(error);
    }
  }
);

const processButton2 = $('processBtn2');

if (processButton2) {
  processButton2.addEventListener('click', () => {
    if (!state.part2.raw) {
      setMessage('Carregue o arquivo da Parte 02 antes de processar.', true);
      return;
    }

    try {
      processPart2(state.part2.raw);
    } catch (error) {
      setMessage(`Erro na Parte 02: ${error.message}`, true);
      console.error(error);
    }
  });
}

function processPart2(text) {
  const lines = text
    .split(/\r?\n/)
    .filter(line => line.trim() !== '');

  const output = lines.map((line, index) => {
    const components = line.split(',');

    if (components.length < 3) {
      throw new Error(
        `A linha ${index + 1} tem menos de três componentes.`
      );
    }

    const values = [
      components[0],
      components[1],
      components.slice(2).join(',')
    ].map(parseFloatOrNA);

    if (values.some(value => !Number.isFinite(value))) {
      throw new Error(
        `A linha ${index + 1} contém um valor não numérico.`
      );
    }

    return `XY=${values.map(value => fmt(value, 2)).join(',')}`;
  });

  state.part2.concat = output;

  const downloadButton = $('downloadConcat');
  if (downloadButton) downloadButton.disabled = false;

  setText('part2-summary', `Parte 02 processada: ${output.length} linhas.`);
  setMessage('Parte 02 pronta para download.');
}

const downloadButton2 = $('downloadConcat');

if (downloadButton2) {
  downloadButton2.addEventListener('click', () => {
    if (!state.part2.concat) {
      setMessage('Não há dados processados na Parte 02.', true);
      return;
    }

    const blob = new Blob(
      [state.part2.concat.join('\n')],
      { type: 'text/plain;charset=utf-8' }
    );

    saveAs(blob, 'CONCATENADO.txt');
  });
}

// ---------- Parte 03 ----------

const processButton3 = $('processBtn3');

if (processButton3) {
  processButton3.addEventListener('click', () => {
    if (!state.shared.raw) {
      setMessage('Carregue o arquivo de entrada antes de processar.', true);
      return;
    }

    try {
      processPart3(state.shared.raw);
    } catch (error) {
      setMessage(`Erro na Parte 03: ${error.message}`, true);
      console.error(error);
    }
  });
}

function processPart3(text) {
  setMessage('Processando Parte 03...');

  const { records } = parseInputData(text);

  // Os registros são ordenados pelo parser compartilhado.
  // A seleção usa o primeiro registro e, em seguida, o primeiro registro
  // que esteja pelo menos 17 minutos após o último selecionado.
  const selected = [];
  let lastSelectedTime = null;

  for (const record of records) {
    if (
      lastSelectedTime === null ||
      record.time.getTime() - lastSelectedTime >= CONFIG.SAMPLE_INTERVAL_MS
    ) {
      selected.push(record);
      lastSelectedTime = record.time.getTime();
    }
  }

  const tableRows = selected.map(record => {
    const rovHeight = Math.abs(record.heightROV);
    const tmsHeight = Math.abs(record.heightTMS);

    const dateString = [
      String(record.time.getDate()).padStart(2, '0'),
      String(record.time.getMonth() + 1).padStart(2, '0'),
      record.time.getFullYear()
    ].join('/');

    const timeString = [
      String(record.time.getHours()).padStart(2, '0'),
      String(record.time.getMinutes()).padStart(2, '0'),
      String(record.time.getSeconds()).padStart(2, '0')
    ].join(':');

    const formatOneDecimal = value =>
      Number.isFinite(value)
        ? value.toFixed(1).replace('.', ',')
        : '';

    const difference =
      Number.isFinite(rovHeight) && Number.isFinite(tmsHeight)
        ? rovHeight - tmsHeight
        : NaN;

    return {
      DATA: dateString,
      HORA: timeString,
      ROV: formatOneDecimal(rovHeight),
      TMS: formatOneDecimal(tmsHeight),
      DIFERENCA: formatOneDecimal(difference)
    };
  });

  renderPart3Table(tableRows);
  state.part3.table = tableRows;

  setText(
    'part3-summary',
    `Parte 03 processada — linhas válidas: ${records.length}, ` +
    `linhas selecionadas (intervalo mínimo de 17 min): ${tableRows.length}.`
  );

  setMessage('Parte 03 concluída. Gerando arquivo XLSX...');
  downloadPart3Xlsx();
}

function renderPart3Table(rows) {
  const container = $('table3container');
  if (!container) return;

  container.replaceChildren();

  if (!rows.length) {
    container.textContent = 'Nenhuma linha selecionada.';
    return;
  }

  const titles = ['DATA', 'HORA', 'ROV', 'TMS', 'DIFERENCA'];
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headerRow = document.createElement('tr');

  for (const title of titles) {
    const th = document.createElement('th');
    th.textContent = title === 'DIFERENCA' ? 'DIFERENÇA' : title;
    headerRow.appendChild(th);
  }

  thead.appendChild(headerRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');

  for (const row of rows) {
    const tr = document.createElement('tr');

    for (const title of titles) {
      const td = document.createElement('td');
      td.textContent = row[title];
      tr.appendChild(td);
    }

    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  container.appendChild(table);
}

function downloadPart3Xlsx() {
  const rows = state.part3.table;

  if (!rows || rows.length === 0) {
    setMessage('Nenhuma tabela pronta para download XLSX.', true);
    return;
  }

  if (typeof XLSX === 'undefined') {
    throw new Error('A biblioteca SheetJS (XLSX) não está carregada.');
  }

  if (typeof saveAs !== 'function') {
    throw new Error('A biblioteca FileSaver (saveAs) não está carregada.');
  }

  const worksheetData = [
    ['DATA', 'HORA', 'ROV', 'TMS', 'DIFERENÇA'],
    ...rows.map(row => [
      row.DATA,
      row.HORA,
      row.ROV,
      row.TMS,
      row.DIFERENCA
    ])
  ];

  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.aoa_to_sheet(worksheetData);

  XLSX.utils.book_append_sheet(workbook, worksheet, 'Profundidades');

  const workbookOutput = XLSX.write(workbook, {
    bookType: 'xlsx',
    type: 'array'
  });

  const blob = new Blob([workbookOutput], {
    type: 'application/octet-stream'
  });

  saveAs(blob, 'PROFUNDIDADE TMS X ROV.xlsx');
  setMessage('Download do arquivo XLSX concluído.');
}

// ---------- Inicialização ----------

function initializeApp() {
  setupStampInput();
  setMessage('Pronto. Carregue um arquivo em uma das áreas de entrada.');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializeApp, { once: true });
} else {
  initializeApp();
}
