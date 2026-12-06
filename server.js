
const ee = require('@google/earthengine');
const http = require('http');
const fs = require('fs');

const PORT = 3001;
const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID;
const KEY_PATH = process.env.GOOGLE_APPLICATION_CREDENTIALS;

const privateKey = JSON.parse(
    fs.readFileSync(KEY_PATH, 'utf8')
);

function initializeEarthEngine() {
    return new Promise((resolve, reject) => {
        ee.data.authenticateViaPrivateKey(
            privateKey,
            () => {
                ee.initialize(
                    null,
                    null,
                    resolve,
                    reject,
                    null,
                    PROJECT_ID
                );
            },
            reject
        );
    });
}

function logCollectionInfo(collection, indexName) {

    collection.size().evaluate((count, error) => {

        if (error) {
            console.error(
                `[${indexName}] Collection size error:`,
                error
            );

            return;
        }

        console.log(
            `[${indexName}] Number of Sentinel-2 images: ${count}`
        );
    });
}

function logImageStats(image, geometry, indexName, label) {

    image.reduceRegion({
        reducer: ee.Reducer.minMax(),
        geometry: geometry,
        scale: 20,
        maxPixels: 1e9,
        tileScale: 4
    }).evaluate((stats, error) => {

        if (error) {
            console.error(
                `[${indexName}] ${label} error:`,
                error
            );

            return;
        }

        console.log(
            `[${indexName}] ${label}:`,
            stats
        );
    });
}

function buildIndexExpression(parameters, indexName) {

    const feature = JSON.parse(parameters.geoJson);

    if (feature.type !== 'Feature' || !feature.geometry) {
        throw new Error(
            'Expected GeoJSON Feature with geometry'
        );
    }

    const geometry = ee.Geometry(feature.geometry);

    const dateStart = parameters.dateStart;

    const dateEnd = ee.Date(parameters.dateEnd)
        .advance(1, 'day');

    const cloudMax = parameters.cloudMax;

    function maskS2clouds(image) {

        const qa = image.select('QA60');

        const cloudBitMask = 1 << 10;
        const cirrusBitMask = 1 << 11;

        const mask = qa.bitwiseAnd(cloudBitMask).eq(0)
            .and(qa.bitwiseAnd(cirrusBitMask).eq(0));

        return image.updateMask(mask).divide(10000);
    }

    const initialCollection = ee.ImageCollection(
        'COPERNICUS/S2_SR_HARMONIZED'
    )
        .filterBounds(geometry)
        .filterDate(dateStart, dateEnd);

    const collection = initialCollection.filter(
        ee.Filter.lt(
            'CLOUDY_PIXEL_PERCENTAGE',
            cloudMax
        )
    );

    logCollectionInfo(
        initialCollection,
        `${indexName} BEFORE CLOUD FILTER`
    );

    logCollectionInfo(
        collection,
        `${indexName} AFTER CLOUD FILTER`
    );

    const composite = collection
        .map(maskS2clouds)
        .select(['B2', 'B3', 'B4', 'B5', 'B8', 'B11'])
        .median()
        .clip(geometry);

    logImageStats(
        composite,
        geometry,
        indexName,
        'COMPOSITE STATISTICS'
    );

    composite.mask()
        .reduceRegion({
            reducer: ee.Reducer.sum(),
            geometry: geometry,
            scale: 20,
            maxPixels: 1e9,
            tileScale: 4
        })
        .evaluate((stats, error) => {

            if (error) {
                console.error(
                    `[${indexName}] Valid pixels error:`,
                    error
                );

                return;
            }

            console.log(
                `[${indexName}] VALID PIXELS BY BAND:`,
                stats
            );
        });

    let result;

    switch (indexName) {

        case 'NDMI':

            result = composite
                .normalizedDifference(['B8', 'B11'])
                .rename('NDMI');

            break;

        case 'NDVI':

            result = composite
                .normalizedDifference(['B8', 'B4'])
                .rename('NDVI');

            break;

        case 'PRI':
            result = composite
                .normalizedDifference(['B3', 'B4'])
                .rename('PRI');
            break;
        
        case 'CIrededge':
            result = composite.expression(
                '(NIR / RE1) - 1',
                {
                    'NIR': composite.select('B8'),
                    'RE1': composite.select('B5')
                }
            ).rename('CIrededge');
            break;

        default:

            throw new Error(
                `Unsupported index: ${indexName}`
            );
    }

    logImageStats(
        result,
        geometry,
        indexName,
        'INDEX STATISTICS'
    );

    return result.serialize();
}

async function startServer() {

    await initializeEarthEngine();

    const server = http.createServer((req, res) => {

        const routes = {
            '/ndmi': 'NDMI',
            '/ndvi': 'NDVI',
            '/pri': 'PRI',
            '/ci-red-edge': 'CIrededge'
        };

        const indexName = routes[req.url];

        if (req.method !== 'POST' || !indexName) {

            res.writeHead(404);
            res.end();

            return;
        }

        let body = '';

        req.on('data', chunk => {
            body += chunk;
        });

        req.on('end', () => {

            try {

                const parameters = JSON.parse(body);

                const expression = buildIndexExpression(
                    parameters,
                    indexName
                );

                res.writeHead(200, {
                    'Content-Type': 'application/json'
                });

                res.end(expression);

                console.log(
                    `${indexName} expression successfully built`
                );

            } catch (error) {

                console.error(
                    `${indexName} expression error:`,
                    error
                );

                res.writeHead(400, {
                    'Content-Type': 'application/json'
                });

                res.end(JSON.stringify({
                    error: error.message
                }));
            }
        });
    });

    server.listen(PORT, '0.0.0.0', () => {
        console.log(`Expression Builder started on port ${PORT}`);
    });

}

startServer().catch(error => {
    console.error(
        'Expression Builder initialization failed:',
        error
    );

    process.exit(1);
});
